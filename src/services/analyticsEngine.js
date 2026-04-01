// src/services/analyticsEngine.js
// ─────────────────────────────────────────────────────────────
//  Whisper transcription + pyannote diarization + LangChain LLM analysis.
//
//  Two Azure resources:
//   - Whisper: ai-manish0020ai119617536253.openai.azure.com (api-version 2024-06-01)
//   - GPT-4o:  prexi-bot.openai.azure.com (api-version 2024-10-21)
//
//  Pipeline per call:
//   1. Download audio → temp file (axios streaming)
//   2. [PARALLEL] Whisper /transcriptions → original language text
//   3. [PARALLEL] Whisper /translations   → English text
//   4. [PARALLEL] pyannote microservice   → speaker segments (optional)
//   5. Detect hallucination (>40% word/phrase repetition)
//   6. GPT-4o analysis via LangChain (direction-aware prompt + Zod schema)
//      → returns cleaned_transcript (speaker-labeled turns) when diarization available
//   7. FINALLY: delete temp file — guaranteed cleanup
//
//  Diarization is OPTIONAL — if DIARIZE_URL is not set or the service is down,
//  the pipeline continues normally and transcript_labeled stays null.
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
const { updateAnalysisProgress } = require('./callDataService');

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
  call_outcome: z.enum(['resolved', 'escalated', 'pending', 'no_answer', 'failed', '' ]),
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
  // Overall confidence in this analysis (0.0 = very uncertain, 1.0 = very confident)
  // Based on transcript clarity, call completeness, signal strength
  analysis_confidence: z.number().min(0).max(1).optional().default(0.5),
  // Speaker-labeled transcript turns — only present when diarization was available
  cleaned_transcript: z.array(z.object({
    label: z.string(),
    start: z.number(),
    end: z.number(),
    text: z.string(),
  })).optional().default([]),
});

const outboundSchema = z.object({
  sentiment_label: z.enum(['positive', 'neutral', 'negative']),
  sentiment_score: z.number().min(-1).max(1),
  outreach_outcome: z.preprocess((val) => {
    const known = ['interested', 'not_interested', 'callback_scheduled', 'no_answer', 'wrong_number', 'do_not_call'];
    const v = String(val || '').toLowerCase().replace(/\s+/g, '_');
    if (known.includes(v)) return v;
    if (v.includes('voicemail') || v.includes('busy') || v.includes('unanswered')) return 'no_answer';
    if (v.includes('callback') || v.includes('call_back')) return 'callback_scheduled';
    if (v.includes('dnc') || v.includes('do_not')) return 'do_not_call';
    if (v.includes('interested')) return 'interested';
    return 'not_interested';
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
  // Overall confidence in this analysis (0.0–1.0)
  analysis_confidence: z.number().min(0).max(1).optional().default(0.5),
  // Speaker-labeled transcript turns — only present when diarization was available
  cleaned_transcript: z.array(z.object({
    label: z.string(),
    start: z.number(),
    end: z.number(),
    text: z.string(),
  })).optional().default([]),
});

function getSchemaForCall(call) {
  return call.direction === 'outbound' ? outboundSchema : inboundSchema;
}

// ═══════════════════════════════════════════════════════════════
// HALLUCINATION DETECTION
// Three checks:
//  1. Global: any single word > 40% of all words
//  2. Tail:   in the last 25% of text, any word > 60% → trailing hallucination
//  3. Phrase: same sentence repeated > 50% of all sentences
// Also strips the hallucinated tail from the transcript.
// ═══════════════════════════════════════════════════════════════

function isHallucinated(text) {
  if (!text || text.trim().length < 10) return false;
  const words = text.trim().split(/\s+/);
  if (words.length < 4) return false;

  // Check 1: Global single-word repetition (>40%)
  const counts = {};
  for (const w of words) counts[w] = (counts[w] || 0) + 1;
  const topCount = Math.max(...Object.values(counts));
  if ((topCount / words.length) > 0.4) return true;

  // Check 2: Trailing single-word repetition — last 25% of words
  const tailStart = Math.floor(words.length * 0.75);
  const tail = words.slice(tailStart);
  if (tail.length >= 10) {
    const tailCounts = {};
    for (const w of tail) tailCounts[w] = (tailCounts[w] || 0) + 1;
    const tailTop = Math.max(...Object.values(tailCounts));
    if ((tailTop / tail.length) > 0.6) return true;
  }

  // Check 3: Phrase-level repetition — same sentence repeated > 50%
  // Catches cases like "Good Evening Sir, I am Shweta..." repeated 7 times
  // where no single WORD exceeds 40% but the whole PHRASE repeats
  const sentences = text.split(/[.!?]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.split(/\s+/).length >= 5);  // only meaningful phrases (5+ words)
  if (sentences.length >= 3) {
    const sentCounts = {};
    for (const s of sentences) sentCounts[s] = (sentCounts[s] || 0) + 1;
    const topSentCount = Math.max(...Object.values(sentCounts));
    if ((topSentCount / sentences.length) > 0.5) return true;
  }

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

  // Word-level: scan backwards through ALL hallucinated windows to find
  // where the hallucination STARTS (not just where it ends).
  // Old bug: returned on the first hallucinated window (near the end),
  // which barely stripped anything.
  let hallStart = -1;
  for (let i = words.length - 20; i >= 0; i--) {
    const window = words.slice(i, i + 20);
    const wCounts = {};
    for (const w of window) wCounts[w] = (wCounts[w] || 0) + 1;
    const topW = Math.max(...Object.values(wCounts));
    if ((topW / window.length) >= 0.8) {
      hallStart = i; // keep scanning back to find the earliest hallucinated window
    } else {
      break; // found clean text — hallucination starts at hallStart
    }
  }
  if (hallStart > 0) {
    return words.slice(0, hallStart).join(' ');
  }

  // Phrase-level: deduplicate repeated sentences
  // (for phrase hallucinations like "Good Evening Sir..." repeated 7x)
  const sentences = text.split(/(?<=[.!?])\s+/);
  if (sentences.length >= 3) {
    const normalized = sentences.map(s => s.trim().toLowerCase());
    const sentCounts = {};
    for (const s of normalized) sentCounts[s] = (sentCounts[s] || 0) + 1;
    const topSentCount = Math.max(...Object.values(sentCounts));
    if ((topSentCount / sentences.length) > 0.5) {
      // Keep first occurrence of each sentence, drop duplicates
      const seen = new Set();
      const clean = [];
      for (let i = 0; i < sentences.length; i++) {
        if (seen.has(normalized[i])) continue;
        seen.add(normalized[i]);
        clean.push(sentences[i]);
      }
      return clean.join(' ');
    }
  }

  return text;
}

// ═══════════════════════════════════════════════════════════════
// DIARIZATION — call pyannote microservice
// Optional: if DIARIZE_URL not set or service down, returns null (non-fatal)
// ═══════════════════════════════════════════════════════════════

async function diarizeAudio(audioPath, numSpeakers = 2) {
  const diarizeUrl = process.env.DIARIZE_URL;
  if (!diarizeUrl) return null;

  try {
    const audioBuffer = fs.readFileSync(audioPath);

    const response = await axios.post(`${diarizeUrl}/diarize`, audioBuffer, {
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-Num-Speakers': String(numSpeakers),
      },
      timeout: 300000, // 5 min — long calls take time on CPU
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    });

    const segments = response.data.segments;
    logger.info(
      `  [Diarize] ${segments.length} turns | speakers: ${[...new Set(segments.map(s => s.speaker))].join(', ')} | ${response.data.elapsed_seconds}s`
    );
    return segments;

  } catch (err) {
    // Non-fatal — log and continue without diarization
    const detail = err.response?.data?.detail || err.message;
    logger.warn(`  [Diarize] Skipped (non-fatal): ${detail}`);
    return null;
  }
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
  const id = call.cx_call_id;

  try {
    // ── 1. Download ───────────────────────────────────────────────
    logger.info(`    [${id}] ↓ Downloading audio from storage...`);
    tmpPath = await downloadAudioToTempFile(call.recording_url, id);
    const fileSizeKb = Math.round(fs.statSync(tmpPath).size / 1024);
    logger.info(`    [${id}] ↓ Download OK — ${fileSizeKb} KB → ${path.basename(tmpPath)}`);

    // ── 2+3+4. Whisper (transcription + translation) + Diarization in parallel ──
    logger.info(`    [${id}] ◎ Whisper transcription + translation + diarization (parallel)...`);
    const whisperStart = Date.now();

    const [transcriptResult, translationResult, diarizationSegments] = await Promise.all([
      whisperClient.audio.transcriptions.create({
        model: process.env.WHISPER_DEPLOYMENT || 'whisper',
        file: fs.createReadStream(tmpPath),
        response_format: 'verbose_json',
        temperature: 0,
      }),
      whisperClient.audio.translations.create({
        model: process.env.WHISPER_DEPLOYMENT || 'whisper',
        file: fs.createReadStream(tmpPath),
        response_format: 'verbose_json',
        temperature: 0,
      }),
      diarizeAudio(tmpPath),
    ]);

    const whisperMs = Date.now() - whisperStart;
    const lang = transcriptResult.language || 'unknown';
    const origChars = transcriptResult.text?.length || 0;
    const engChars = translationResult.text?.length || 0;
    const diarizeInfo = diarizationSegments
      ? `${diarizationSegments.length} speaker segments`
      : 'diarization skipped';
    logger.info(`    [${id}] ◎ Whisper OK — lang=${lang}, ${origChars} chars original, ${engChars} chars English, ${diarizeInfo} (${whisperMs}ms)`);

    // ── 5. Hallucination detection ────────────────────────────────
    const hallucinatedOriginal = isHallucinated(transcriptResult.text);
    const hallucinatedEnglish  = isHallucinated(translationResult.text);
    const hallucinated = hallucinatedOriginal || hallucinatedEnglish;

    let cleanOriginal = transcriptResult.text;
    let cleanEnglish  = translationResult.text;
    if (hallucinated) {
      cleanOriginal = stripHallucinatedTail(transcriptResult.text);
      cleanEnglish  = stripHallucinatedTail(translationResult.text);
      logger.warn(`    [${id}] ⚠ Hallucination detected — tail stripped. Original: ${origChars}→${cleanOriginal.length} chars, English: ${engChars}→${cleanEnglish.length} chars`);
    }

    return {
      transcript_original:     cleanOriginal,
      transcript_english:      cleanEnglish,
      transcript_language:     lang,
      transcript_hallucinated: hallucinated,
      diarization_segments:    diarizationSegments,
      transcription_status:    'done',
      transcribed_at:          new Date().toISOString(),
    };

  } catch (err) {
    logger.error(`    [${id}] ✗ Transcription FAILED — ${err.message}`);
    return {
      transcription_status: 'failed',
      transcription_error:  err.message.slice(0, 500),
    };

  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// ANALYZE CALL — LangChain pipeline with direction-aware schema
// ═══════════════════════════════════════════════════════════════

async function analyzeCall(call, tenantId) {
  const config = getTenantConfig(tenantId);
  // Don't pass diarization to hallucinated transcripts — timestamps are meaningless
  // against repeated/fake text and cause GPT to return empty responses on long prompts
  const diarizationForPrompt = call.transcript_hallucinated ? null : (call.diarization_segments || null);
  const prompt = buildAnalysisPrompt(call, call.transcript_english, config, diarizationForPrompt);
  const schema = getSchemaForCall(call);
  const parser = StructuredOutputParser.fromZodSchema(schema);

  // Helper: call GPT and return parsed+validated result
  // Retries once if GPT returns empty (happens on contradictory/long prompts)
  async function callGPTWithRetry(promptText, retries = 1) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const response = await gptModel.invoke([new HumanMessage(promptText)]);
      let rawContent = response.content;

      if (typeof rawContent === 'string') {
        rawContent = rawContent.trim();
        if (rawContent.startsWith('```')) {
          rawContent = rawContent.split('```')[1];
          if (rawContent.startsWith('json')) rawContent = rawContent.slice(4);
          rawContent = rawContent.trim();
        }
      }

      if (!rawContent) {
        if (attempt < retries) {
          logger.warn(`  [Analysis] GPT returned empty on attempt ${attempt + 1}, retrying without diarization...`);
          // On retry: rebuild prompt without diarization to reduce complexity
          promptText = buildAnalysisPrompt(call, call.transcript_english, config, null);
          continue;
        }
        throw new Error('GPT returned empty response after retries');
      }

      try {
        return JSON.parse(rawContent);
      } catch {
        return await parser.parse(rawContent);
      }
    }
  }

  try {
    const parsed = await callGPTWithRetry(prompt);

    // Validate with Zod
    const validated = schema.parse(parsed);

    // Build DB update object
    const update = {
      sentiment_label:         validated.sentiment_label,
      sentiment_score:         validated.sentiment_score,
      key_topic:               validated.key_topic,
      escalation_risk:         validated.escalation_risk,
      customer_emotion:        validated.customer_emotion || null,
      agent_performance:       validated.agent_performance || null,
      analysis_summary:        validated.summary || null,
      analysis_flags:          validated.flags || [],
      improvement_suggestions: validated.improvement_suggestions || [],
      analysis_confidence:     validated.analysis_confidence ?? 0.5,
      // Speaker-labeled transcript — only populated when diarization ran
      transcript_labeled:      validated.cleaned_transcript?.length
                                 ? validated.cleaned_transcript
                                 : null,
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
  const limit   = options.limit   || 9999;
  const force   = options.force   || false;
  const batchId = options.batchId || null;
  const concurrency = parseInt(process.env.AUDIO_CONCURRENCY || '5', 10);

  logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  logger.info(`  PIPELINE START`);
  logger.info(`    project_key : ${agentKey}`);
  logger.info(`    tenant      : ${tenantId}`);
  logger.info(`    batch_id    : ${batchId ?? '(all unprocessed)'}`);
  logger.info(`    force       : ${force}`);
  logger.info(`    concurrency : ${concurrency}`);
  logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  // Get calls that need processing
  let query = supabase
    .from('call_records')
    .select('*')
    .eq('project_key', agentKey)
    .eq('tenant_id', tenantId)
    .limit(limit);

  if (batchId) query = query.eq('batch_id', batchId);

  if (force) {
    query = query.is('skip_reason', null);
  } else {
    query = query.eq('transcription_status', 'pending');
  }

  const { data: calls, error } = await query;
  if (error) throw error;

  if (!calls || calls.length === 0) {
    logger.info('  No calls to process — all done or none queued.');
    return { done: 0, failed: 0, total: 0 };
  }

  logger.info(`  Queued for processing : ${calls.length} calls`);
  logger.info(`  Estimated time        : ~${Math.ceil(calls.length * 45 / 60)} min (45s/call avg)`);
  logger.info('────────────────────────────────────────────────────────────');

  let done = 0, failed = 0;
  const startTime = Date.now();

  // Process in chunks
  for (let i = 0; i < calls.length; i += concurrency) {
    const chunk = calls.slice(i, i + concurrency);
    const chunkNum = Math.floor(i / concurrency) + 1;
    const totalChunks = Math.ceil(calls.length / concurrency);

    logger.info(`  [Chunk ${chunkNum}/${totalChunks}] Processing ${chunk.length} calls in parallel...`);

    await Promise.all(chunk.map(async (call) => {
      const callLabel = `${call.cx_call_id} (${call.direction}, ${call.duration_seconds}s)`;
      try {
        // ── STAGE 1: Download + Whisper + Pyannote ────────────────
        logger.info(`    [${call.cx_call_id}] Stage 1/3 → Downloading audio...`);
        const transcription = await transcribeCall(call);

        await supabase.from('call_records')
          .update({
            transcription_status: transcription.transcription_status,
            transcription_error:  transcription.transcription_error || null,
            transcribed_at:       transcription.transcribed_at || null,
          })
          .eq('id', call.id);

        if (transcription.transcription_status !== 'done') {
          logger.warn(`    [${call.cx_call_id}] Stage 1 FAILED — transcription_status=${transcription.transcription_status}. Falling back to metadata-only analysis.`);
        } else {
          const lang = transcription.transcript_language || 'unknown';
          const hallucFlag = transcription.transcript_hallucinated ? ' ⚠ hallucination detected' : '';
          logger.info(`    [${call.cx_call_id}] Stage 1/3 ✓ Whisper done — lang=${lang}${hallucFlag}`);
        }

        // ── STAGE 2: GPT-4o Analysis ──────────────────────────────
        logger.info(`    [${call.cx_call_id}] Stage 2/3 → GPT-4o analysis (${call.direction})...`);
        if (transcription.transcription_status === 'done') {
          const updatedCall = { ...call, ...transcription };
          const analysis = await analyzeCall(updatedCall, tenantId);

          if (transcription.transcript_hallucinated) {
            analysis.analysis_confidence = Math.min(analysis.analysis_confidence ?? 0.5, 0.4);
          }

          // ── STAGE 3: Write to DB ──────────────────────────────
          logger.info(`    [${call.cx_call_id}] Stage 3/3 → Writing to call_analysis...`);
          await supabase.from('call_analysis')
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

          const outcome = analysis.call_outcome || analysis.outreach_outcome || '—';
          const sentiment = analysis.sentiment_label || '—';
          logger.info(`    [${call.cx_call_id}] Stage 3/3 ✓ Saved — outcome=${outcome}, sentiment=${sentiment}`);
        } else {
          // Transcription failed — metadata-only analysis
          const analysis = await analyzeCall(call, tenantId);
          await supabase.from('call_analysis')
            .upsert({
              call_record_id:   call.id,
              ...analysis,
              analyzed_at:      new Date().toISOString(),
              analysis_version: (call.analysis_version || 0) + 1,
            }, { onConflict: 'call_record_id' });
          logger.info(`    [${call.cx_call_id}] Stage 3/3 ✓ Saved (metadata-only, no transcript)`);
        }

        done++;
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        const rate = elapsed > 0 ? (done / elapsed).toFixed(2) : '—';
        const remaining = calls.length - done - failed;
        const etaSecs = rate > 0 ? Math.round(remaining / rate) : '?';
        logger.info(`  ✅ [${done + failed}/${calls.length}] ${callLabel} — ${done} done, ${failed} failed, ETA ~${etaSecs}s`);

      } catch (err) {
        failed++;
        logger.error(`  ❌ [${done + failed}/${calls.length}] ${callLabel} — ${err.message}`);
        await supabase.from('call_records')
          .update({
            transcription_status: 'failed',
            transcription_error:  err.message.slice(0, 500),
          })
          .eq('id', call.id);
      }
    }));

    // Progress summary after each chunk
    const chunkElapsed = Math.round((Date.now() - startTime) / 1000);
    logger.info(`  [Chunk ${chunkNum}/${totalChunks}] done — ${done} ✅  ${failed} ❌  (${chunkElapsed}s elapsed)`);

    try {
      await updateAnalysisProgress(agentKey, tenantId);
    } catch (e) {
      logger.warn('  Progress update failed (non-fatal)', { error: e.message });
    }
  }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  logger.info(`  PIPELINE COMPLETE`);
  logger.info(`    Total   : ${calls.length}`);
  logger.info(`    Success : ${done}`);
  logger.info(`    Failed  : ${failed}`);
  logger.info(`    Time    : ${elapsed}s`);
  logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  return { done, failed, total: calls.length, elapsed_seconds: elapsed };
}

module.exports = {
  transcribeCall,
  analyzeCall,
  processAgentCalls,
  isHallucinated,
};
