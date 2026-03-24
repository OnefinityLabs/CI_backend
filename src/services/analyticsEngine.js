// src/services/analyticsEngine.js
// ─────────────────────────────────────────────────────────────
//  Whisper transcription + LangChain LLM analysis pipeline.
//
//  Two Azure resources:
//   - Whisper: ai-manish0020ai119617536253.openai.azure.com (api-version 2024-06-01)
//   - GPT-4o:  prexi-bot.openai.azure.com (api-version 2024-10-21)
//
//  Pipeline per call:
//   1. Download audio → temp file (axios streaming)
//   2. Whisper /transcriptions → original language text
//   3. Whisper /translations → English text
//   4. Detect hallucination (>40% word repetition)
//   5. GPT-4o analysis via LangChain (direction-aware prompt + Zod schema)
//   6. FINALLY: delete temp file — guaranteed cleanup
// ─────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const { z } = require('zod');

const { AzureOpenAI } = require('openai');
const { AzureChatOpenAI } = require('@langchain/openai');
const { StructuredOutputParser } = require('@langchain/core/output_parsers');
const { RunnableSequence } = require('@langchain/core/runnables');
const { HumanMessage } = require('@langchain/core/messages');

const supabase = require('../utils/supabase');
const logger = require('../utils/logger');
const { getTenantConfig } = require('./tenantConfig');
const { buildAnalysisPrompt } = require('../prompts/promptBuilder');
const { updateAnalysisProgress } = require('./pocDataService');

// ═══════════════════════════════════════════════════════════════
// CLIENTS — Two separate Azure resources
// ═══════════════════════════════════════════════════════════════

// Whisper client (personal resource)
const whisperClient = new AzureOpenAI({
  endpoint: process.env.WHISPER_ENDPOINT,
  apiKey: process.env.WHISPER_API_KEY,
  apiVersion: '2024-06-01',
});

// GPT client via LangChain (boss's resource)
const gptModel = new AzureChatOpenAI({
  azureOpenAIApiKey: process.env.AZURE_OPENAI_KEY,
  azureOpenAIApiInstanceName: process.env.AZURE_OPENAI_INSTANCE,
  azureOpenAIApiDeploymentName: process.env.AZURE_OPENAI_DEPLOYMENT,
  azureOpenAIApiVersion: process.env.AZURE_OPENAI_API_VERSION || '2024-10-21',
  temperature: 0,
  maxRetries: 3,
});

// ═══════════════════════════════════════════════════════════════
// ZOD SCHEMAS — Two schemas, one per direction
// ═══════════════════════════════════════════════════════════════

const inboundSchema = z.object({
  sentiment_label: z.enum(['positive', 'neutral', 'negative']),
  sentiment_score: z.number().min(-1).max(1),
  call_outcome: z.enum(['resolved', 'escalated', 'pending', 'no_answer', 'failed']),
  primary_intent: z.string(),
  key_topic: z.string().max(200),
  escalation_risk: z.number().min(0).max(1),
  fcr_eligible: z.boolean(),
  customer_emotion: z.string().optional(),
  agent_performance: z.enum(['good', 'average', 'poor']).optional(),
  repeat_contact_risk: z.boolean().optional(),
  summary: z.string().optional(),
  flags: z.array(z.string()).optional().default([]),
  failure_reasons: z.array(z.object({
    category: z.string(),
    confidence: z.number(),
    explanation: z.string(),
  })).optional().default([]),
  improvement_suggestions: z.array(z.string()).optional().default([]),
});

const outboundSchema = z.object({
  sentiment_label: z.enum(['positive', 'neutral', 'negative']),
  sentiment_score: z.number().min(-1).max(1),
  outreach_outcome: z.preprocess((val) => {
    // Normalize close-but-not-exact GPT values to our enum
    const known = ['interested', 'not_interested', 'callback_scheduled', 'no_answer', 'wrong_number', 'do_not_call'];
    const v = String(val || '').toLowerCase().replace(/\s+/g, '_');
    if (known.includes(v)) return v;
    // Map common GPT variations
    if (v.includes('voicemail') || v.includes('busy') || v.includes('unanswered')) return 'no_answer';
    if (v.includes('callback') || v.includes('call_back')) return 'callback_scheduled';
    if (v.includes('dnc') || v.includes('do_not')) return 'do_not_call';
    if (v.includes('interested')) return 'interested';
    return 'not_interested'; // safe fallback
  }, z.enum(['interested', 'not_interested', 'callback_scheduled', 'no_answer', 'wrong_number', 'do_not_call'])),
  outreach_reason: z.string().optional(),
  lead_quality: z.enum(['hot', 'warm', 'cold', 'invalid']).optional(),
  key_topic: z.string().max(200),
  escalation_risk: z.number().min(0).max(1),
  customer_emotion: z.string().optional(),
  agent_performance: z.enum(['good', 'average', 'poor']).optional(),
  callback_requested: z.boolean().optional(),
  summary: z.string().optional(),
  flags: z.array(z.string()).optional().default([]),
  improvement_suggestions: z.array(z.string()).optional().default([]),
});

function getSchemaForCall(call) {
  return call.direction === 'outbound' ? outboundSchema : inboundSchema;
}

// ═══════════════════════════════════════════════════════════════
// HALLUCINATION DETECTION 
// Two checks:
//  1. Global: any single word > 40% of all words
//  2. Tail:   in the last 25% of text, any word > 60% → trailing hallucination
// Also strips the hallucinated tail from the transcript.
// ═══════════════════════════════════════════════════════════════

function isHallucinated(text) {
  if (!text || text.trim().length < 10) return false;
  const words = text.trim().split(/\s+/);
  if (words.length < 4) return false;

  // Check 1: Global repetition (>40%)
  const counts = {};
  for (const w of words) counts[w] = (counts[w] || 0) + 1;
  const topCount = Math.max(...Object.values(counts));
  if ((topCount / words.length) > 0.4) return true;

  // Check 2: Trailing repetition — last 25% of words
  const tailStart = Math.floor(words.length * 0.75);
  const tail = words.slice(tailStart);
  if (tail.length < 10) return false;
  const tailCounts = {};
  for (const w of tail) tailCounts[w] = (tailCounts[w] || 0) + 1;
  const tailTop = Math.max(...Object.values(tailCounts));
  if ((tailTop / tail.length) > 0.6) return true;

  return false;
}

/**
 * Strip trailing hallucinated text from transcript.
 * Detects where repetition starts and truncates.
 */
function stripHallucinatedTail(text) {
  if (!text) return text;
  const words = text.trim().split(/\s+/);
  if (words.length < 20) return text;

  // Sliding window: find where a single word dominates 80%+ of a 20-word window
  for (let i = words.length - 20; i >= Math.floor(words.length * 0.5); i--) {
    const window = words.slice(i, i + 20);
    const wCounts = {};
    for (const w of window) wCounts[w] = (wCounts[w] || 0) + 1;
    const topW = Math.max(...Object.values(wCounts));
    if ((topW / window.length) >= 0.8) {
      // Found start of hallucination — back up to find the clean boundary
      const cleanWords = words.slice(0, i);
      return cleanWords.join(' ');
    }
  }
  return text;
}

// ═══════════════════════════════════════════════════════════════
// AUDIO DOWNLOAD — stream to temp file
// ═══════════════════════════════════════════════════════════════

async function downloadAudioToTempFile(recordingUrl, callId) {
  const tmpDir = os.tmpdir();
  const tmpPath = path.join(tmpDir, `call_${callId}_${Date.now()}.mp3`);

  const response = await axios({
    url: recordingUrl,
    method: 'GET',
    responseType: 'stream',
    timeout: 60000,
  });

  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(tmpPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
  });

  const stats = fs.statSync(tmpPath);
  if (stats.size < 1000) {
    fs.unlinkSync(tmpPath);
    throw new Error(`Downloaded file too small (${stats.size} bytes) — likely empty or error response`);
  }

  return tmpPath;
}

// ═══════════════════════════════════════════════════════════════
// TRANSCRIBE CALL — download + Whisper + hallucination check
// ═══════════════════════════════════════════════════════════════

async function transcribeCall(call) {
  let tmpPath = null;

  try {
    // 1. Download audio to temp file
    logger.info(`  [Download] Call ${call.cx_call_id}...`);
    tmpPath = await downloadAudioToTempFile(call.recording_url, call.cx_call_id);
    logger.info(`  [Download] OK → ${path.basename(tmpPath)}`);

    // 2. Transcribe in original language
    const transcriptResult = await whisperClient.audio.transcriptions.create({
      model: process.env.WHISPER_DEPLOYMENT || 'whisper',
      file: fs.createReadStream(tmpPath),
      response_format: 'verbose_json',
      temperature: 0,
    });

    // 3. Translate to English
    const translationResult = await whisperClient.audio.translations.create({
      model: process.env.WHISPER_DEPLOYMENT || 'whisper',
      file: fs.createReadStream(tmpPath),
      response_format: 'verbose_json',
      temperature: 0,
    });

    // 4. Detect hallucination (both original and English)
    const hallucinatedOriginal = isHallucinated(transcriptResult.text);
    const hallucinatedEnglish = isHallucinated(translationResult.text);
    const hallucinated = hallucinatedOriginal || hallucinatedEnglish;

    // 5. Strip hallucinated tail if detected (keep clean portion)
    let cleanOriginal = transcriptResult.text;
    let cleanEnglish = translationResult.text;
    if (hallucinated) {
      cleanOriginal = stripHallucinatedTail(transcriptResult.text);
      cleanEnglish = stripHallucinatedTail(translationResult.text);
      logger.warn(`  [Hallucination] Call ${call.cx_call_id}: tail stripped. Original: ${transcriptResult.text.length}→${cleanOriginal.length} chars, English: ${translationResult.text.length}→${cleanEnglish.length} chars`);
    }

    return {
      transcript_original: cleanOriginal,
      transcript_english: cleanEnglish,
      transcript_language: transcriptResult.language,
      transcript_hallucinated: hallucinated,
      transcription_status: 'done',
      transcribed_at: new Date().toISOString(),
    };

  } catch (err) {
    logger.error(`  [Transcription FAILED] Call ${call.cx_call_id}: ${err.message}`);
    return {
      transcription_status: 'failed',
      transcription_error: err.message.slice(0, 500),
    };

  } finally {
    // ALWAYS delete temp file — runs even if Whisper crashes
    if (tmpPath && fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
      logger.debug(`  [Cleanup] Deleted ${path.basename(tmpPath)}`);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// ANALYZE CALL — LangChain pipeline with direction-aware schema
// ═══════════════════════════════════════════════════════════════

async function analyzeCall(call, tenantId) {
  const config = getTenantConfig(tenantId);
  const prompt = buildAnalysisPrompt(call, call.transcript_english, config);
  const schema = getSchemaForCall(call);
  const parser = StructuredOutputParser.fromZodSchema(schema);

  try {
    // Call GPT
    const response = await gptModel.invoke([
      new HumanMessage(prompt),
    ]);

    // Parse raw content
    let rawContent = response.content;

    // Strip markdown code fences if present
    if (typeof rawContent === 'string') {
      rawContent = rawContent.trim();
      if (rawContent.startsWith('```')) {
        rawContent = rawContent.split('```')[1];
        if (rawContent.startsWith('json')) rawContent = rawContent.slice(4);
        rawContent = rawContent.trim();
      }
    }

    // Parse JSON
    let parsed;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      // Try LangChain parser as fallback
      parsed = await parser.parse(rawContent);
    }

    // Validate with Zod
    const validated = schema.parse(parsed);

    // Build DB update object
    const update = {
      sentiment_label: validated.sentiment_label,
      sentiment_score: validated.sentiment_score,
      key_topic: validated.key_topic,
      escalation_risk: validated.escalation_risk,
      customer_emotion: validated.customer_emotion || null,
      agent_performance: validated.agent_performance || null,
      analysis_summary: validated.summary || null,
      analysis_flags: validated.flags || [],
      improvement_suggestions: validated.improvement_suggestions || [],
    };

    if (call.direction === 'inbound') {
      update.call_outcome = validated.call_outcome;
      update.primary_intent = validated.primary_intent;
      update.fcr_eligible = validated.fcr_eligible;
      update.repeat_contact_risk = validated.repeat_contact_risk || false;
      update.failure_reasons = validated.failure_reasons || [];
    } else {
      update.outreach_outcome = validated.outreach_outcome;
      update.outreach_reason = validated.outreach_reason || null;
      update.lead_quality = validated.lead_quality || null;
      update.callback_requested = validated.callback_requested || false;
    }

    return update;

  } catch (err) {
    logger.error(`  [Analysis FAILED] Call ${call.cx_call_id}: ${err.message}`);

    // Return safe defaults so the pipeline doesn't crash
    const defaults = {
      sentiment_label: 'neutral',
      sentiment_score: 0,
      key_topic: 'Analysis failed — see logs',
      escalation_risk: 0,
      analysis_summary: `Analysis error: ${err.message.slice(0, 200)}`,
      analysis_flags: ['analysis_error'],
    };

    if (call.direction === 'inbound') {
      defaults.call_outcome = call.status === 'completed' ? 'pending' : 'failed';
      defaults.primary_intent = 'unknown';
      defaults.fcr_eligible = false;
    } else {
      defaults.outreach_outcome = 'no_answer';
      defaults.lead_quality = 'cold';
    }

    return defaults;
  }
}

// ═══════════════════════════════════════════════════════════════
// BATCH PROCESSOR — transcribe + analyze with concurrency
// ═══════════════════════════════════════════════════════════════

async function processAgentCalls(agentKey, tenantId, options = {}) {
  const limit = options.limit || 9999;
  const force = options.force || false;
  const concurrency = parseInt(process.env.AUDIO_CONCURRENCY || '5', 10);

  logger.info(`Starting batch processing: agent=${agentKey}, limit=${limit}, force=${force}, concurrency=${concurrency}`);

  // Get calls that need processing
  let query = supabase
    .from('poc_call_records')
    .select('*')
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .limit(limit);

  if (force) {
    // Re-process everything that has a recording
    query = query.is('skip_reason', null);
  } else {
    // Only pending calls
    query = query.eq('transcription_status', 'pending');
  }

  const { data: calls, error } = await query;
  if (error) throw error;

  if (!calls || calls.length === 0) {
    logger.info('No calls to process');
    return { done: 0, failed: 0, total: 0 };
  }

  logger.info(`Processing ${calls.length} calls (concurrency: ${concurrency})`);

  let done = 0, failed = 0;
  const startTime = Date.now();

  // Process in chunks
  for (let i = 0; i < calls.length; i += concurrency) {
    const chunk = calls.slice(i, i + concurrency);

    await Promise.all(chunk.map(async (call) => {
      try {
        // Step 1: Transcribe
        const transcription = await transcribeCall(call);

        // Update call record with transcription STATUS only
        await supabase.from('poc_call_records')
          .update({
            transcription_status: transcription.transcription_status,
            transcription_error:  transcription.transcription_error || null,
            transcribed_at:       transcription.transcribed_at || null,
          })
          .eq('id', call.id);

        // Step 2: Analyze (only if transcription succeeded)
        if (transcription.transcription_status === 'done') {
          const updatedCall = { ...call, ...transcription };
          const analysis = await analyzeCall(updatedCall, tenantId);

          // UPSERT transcript + analysis into poc_call_analysis
          await supabase.from('poc_call_analysis')
            .upsert({
              call_record_id:          call.id,
              transcript_original:     transcription.transcript_original,
              transcript_english:      transcription.transcript_english,
              transcript_language:     transcription.transcript_language,
              transcript_confidence:   transcription.transcript_confidence || null,
              transcript_hallucinated: transcription.transcript_hallucinated || false,
              ...analysis,
              analyzed_at:             new Date().toISOString(),
              analysis_version:        (call.analysis_version || 0) + 1,
            }, { onConflict: 'call_record_id' });
        } else {
          // Transcription failed — still try metadata-only analysis
          const analysis = await analyzeCall(call, tenantId);
          await supabase.from('poc_call_analysis')
            .upsert({
              call_record_id:   call.id,
              ...analysis,
              analyzed_at:      new Date().toISOString(),
              analysis_version: (call.analysis_version || 0) + 1,
            }, { onConflict: 'call_record_id' });
        }

        done++;
        logger.info(`  [${done + failed}/${calls.length}] ✅ Call ${call.cx_call_id} (${call.direction})`);

      } catch (err) {
        failed++;
        logger.error(`  [${done + failed}/${calls.length}] ❌ Call ${call.cx_call_id}: ${err.message}`);
        await supabase.from('poc_call_records')
          .update({
            transcription_status: 'failed',
            transcription_error:  err.message.slice(0, 500),
          })
          .eq('id', call.id);
      }
    }));

    // Update progress after each chunk
    try {
      await updateAnalysisProgress(agentKey, tenantId);
    } catch (e) {
      logger.warn('Progress update failed (non-fatal)', { error: e.message });
    }
  }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  logger.info(`Batch complete: ${done} success, ${failed} failed, ${elapsed}s elapsed`);

  return { done, failed, total: calls.length, elapsed_seconds: elapsed };
}

module.exports = {
  transcribeCall,
  analyzeCall,
  processAgentCalls,
  isHallucinated,
};
