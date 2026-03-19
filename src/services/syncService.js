// src/services/syncService.js
// ─────────────────────────────────────────────────────────────
//  DB TABLE: public.conversations
//  Columns:
//    conversation_id          text unique
//    agent_db_id              uuid
//    agent_el_id              text
//    status                   text
//    start_time_unix          bigint
//    duration_secs            integer
//    user_name                text
//    transcript               jsonb
//    metadata                 jsonb      ← full raw detail from ElevenLabs
//    cost                     numeric    ← detail.metadata.cost
//    llm_cost                 numeric    ← detail.metadata.charging.llm_charge
//    llm_price                numeric    ← detail.metadata.charging.llm_price
//    transcript_summary       text       ← detail.analysis.transcript_summary
//    primary_question         text       ← detail.analysis.data_collection_results.primary_question.value
//    kb_question_list         jsonb      ← detail.analysis.data_collection_results.kb_question_list
//    non_kb_question_list     jsonb      ← detail.analysis.data_collection_results.non_kb_question_list
//    synced_at                timestamptz
//
//  REQUIRED SUPABASE MIGRATION (run once):
//    ALTER TABLE conversations
//      DROP COLUMN IF EXISTS confidence_score,
//      DROP COLUMN IF EXISTS knowledge_coverage_score,
//      DROP COLUMN IF EXISTS question_category,
//      ADD COLUMN IF NOT EXISTS transcript_summary    text,
//      ADD COLUMN IF NOT EXISTS primary_question      text,
//      ADD COLUMN IF NOT EXISTS kb_question_list      jsonb,
//      ADD COLUMN IF NOT EXISTS non_kb_question_list  jsonb;
// ─────────────────────────────────────────────────────────────

const supabase   = require('../utils/supabase');
const elevenlabs = require('./elevenlabs');
const vapi       = require('./vapi');
const logger     = require('../utils/logger');
const { Errors } = require('../utils/errors');

const DETAIL_BATCH_SIZE     = 8;
const DETAIL_BATCH_DELAY_MS = 150;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// In-memory lock to prevent concurrent syncs for the same agent
const activeSyncs = new Set();

// ─────────────────────────────────────────────────────────────
/**
 * Main sync function (with concurrent-sync guard).
 * Delegates to _syncInner after acquiring the lock.
 */
async function syncConversations(agentDbId, agentElId, apiKey) {
  if (activeSyncs.has(agentDbId)) {
    throw Errors.badRequest('A sync is already in progress for this agent. Please wait for it to finish.');
  }

  activeSyncs.add(agentDbId);
  try {
    return await _syncInner(agentDbId, agentElId, apiKey);
  } finally {
    activeSyncs.delete(agentDbId);
  }
}

// ─────────────────────────────────────────────────────────────
/**
 * Inner sync logic.
 * 1. Find newest start_time_unix already stored.
 * 2. Fetch only newer conversations from ElevenLabs.
 * 3. Fetch full detail for each (transcript, charging, tokens).
 * 4. Upsert into conversations table.
 * 5. Update agents.last_synced_at.
 */
async function _syncInner(agentDbId, agentElId, apiKey) {
  logger.info('Starting conversation sync', { agentDbId, agentElId });

  // ── Step 1: Delta-sync checkpoint ────────────────────────
  const { data: latest, error: latestErr } = await supabase
    .from('conversations')
    .select('start_time_unix')
    .eq('agent_db_id', agentDbId)
    .order('start_time_unix', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestErr) throw Errors.database('Could not read conversation cache', { err: latestErr.message });

  const stopBeforeUnix = latest?.start_time_unix || null;
  logger.info('Sync checkpoint', {
    agentDbId,
    stopBeforeUnix,
    stopBeforeDate: stopBeforeUnix ? new Date(stopBeforeUnix * 1000).toISOString() : 'none — first sync',
  });

  // ── Step 2: Fetch new conversations from ElevenLabs ──────
  const newConvs = await elevenlabs.fetchAllConversations(apiKey, agentElId, stopBeforeUnix);

  if (!newConvs.length) {
    logger.info('Sync complete — no new conversations', { agentDbId });
    const { count } = await supabase
      .from('conversations')
      .select('*', { count: 'exact', head: true })
      .eq('agent_db_id', agentDbId);
    return { newCount: 0, totalCount: count || 0, lastSyncedAt: new Date().toISOString() };
  }

  logger.info(`Fetching details for ${newConvs.length} new conversations`, { agentDbId });

  // ── Step 3: Fetch full details in batches ─────────────────
  const detailedConvs = [];

  for (let i = 0; i < newConvs.length; i += DETAIL_BATCH_SIZE) {
    const batch = newConvs.slice(i, i + DETAIL_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(c => elevenlabs.fetchConversationDetail(apiKey, c.conversation_id))
    );

    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === 'fulfilled' && r.value) {
        detailedConvs.push({ list: batch[j], detail: r.value });
      } else {
        logger.warn('Failed to fetch conversation detail', {
          conversationId: batch[j].conversation_id,
          reason: r.reason?.message || 'unknown',
        });
        detailedConvs.push({ list: batch[j], detail: null });
      }
    }

    if (i + DETAIL_BATCH_SIZE < newConvs.length) {
      await sleep(DETAIL_BATCH_DELAY_MS);
    }
  }

  // ── Step 4: Build rows and upsert ─────────────────────────
  const rows = detailedConvs.map(({ list, detail }) => buildRow(agentDbId, agentElId, list, detail));

  // Log a sample row so we can verify field mapping in Railway logs
  if (rows.length > 0) {
    const sample = rows[0];
    logger.info('Sample row (first conversation):', {
      conversation_id:      sample.conversation_id,
      cost:                 sample.cost,
      llm_cost:             sample.llm_cost,
      llm_price:            sample.llm_price,
      has_transcript:       sample.transcript?.length > 0,
      has_metadata:         Object.keys(sample.metadata || {}).length > 0,
      transcript_summary:   sample.transcript_summary   ? 'present' : null,
      primary_question:     sample.primary_question,
      kb_question_list:     sample.kb_question_list     ? 'present' : null,
      non_kb_question_list: sample.non_kb_question_list ? 'present' : null,
    });
  }

  const { error: upsertErr } = await supabase
    .from('conversations')
    .upsert(rows, { onConflict: 'conversation_id' });

  if (upsertErr) throw Errors.database('Failed to save conversations', { err: upsertErr.message });

  // ── Step 5: Update agents.last_synced_at ──────────────────
  await supabase
    .from('agents')
    .update({ last_synced_at: new Date().toISOString() })
    .eq('id', agentDbId);

  // ── Step 6: Return summary ────────────────────────────────
  const { count: totalCount } = await supabase
    .from('conversations')
    .select('*', { count: 'exact', head: true })
    .eq('agent_db_id', agentDbId);

  logger.info('Sync complete', { agentDbId, newCount: rows.length, totalCount });

  return {
    newCount:     rows.length,
    totalCount:   totalCount || 0,
    lastSyncedAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
/**
 * Builds one DB row from ElevenLabs API response.
 *
 * ElevenLabs detail response shape (verified):
 * {
 *   conversation_id: "conv_xxx",
 *   status: "done",
 *   transcript: [...],
 *   metadata: {
 *     start_time_unix_secs: 1234567890,
 *     call_duration_secs: 120,
 *     cost: 0.0042,
 *     charging: {
 *       llm_charge: 0.0021,
 *       llm_price:  0.001,
 *       llm_usage: { ... }
 *     }
 *   },
 *   analysis: {
 *     transcript_summary: "User asked about...",
 *     evaluation_criteria_results: { ... },
 *     data_collection_results: {
 *       primary_question:    { data_collection_id: "primary_question",    value: "..." },
 *       kb_question_list:    { data_collection_id: "kb_question_list",    value: [...] },
 *       non_kb_question_list:{ data_collection_id: "non_kb_question_list",value: [...] },
 *     },
 *   },
 *   conversation_initiation_client_data: {
 *     dynamic_variables: { user_name: "..." }
 *   }
 * }
 */
function buildRow(agentDbId, agentElId, listItem, detail) {
  // ── Pull from correct paths ───────────────────────────────
  const meta     = detail?.metadata     || listItem?.metadata || {};
  const charging = meta?.charging       || {};
  const tr       = detail?.transcript   || [];

  // ── Token extraction ──────────────────────────────────────
  const llmUsage   = charging?.llm_usage || {};
  const irrevModel = Object.values(llmUsage?.irreversible_generation?.model_usage || {})[0] || {};

  const tokensIn  = irrevModel?.input?.tokens        || 0;
  const tokensOut = irrevModel?.output_total?.tokens || 0;

  // ── Analysis extraction ───────────────────────────────────
  const analysis    = detail?.analysis || {};
  const dataResults = analysis?.data_collection_results || {};

  // Data collection fields
  const primaryQuestion   = dataResults?.primary_question?.value    ?? null;
  const kbQuestionList    = dataResults?.kb_question_list?.value    ?? null;
  const nonKbQuestionList = dataResults?.non_kb_question_list?.value ?? null;

  // Transcript summary
  const transcriptSummary = analysis?.transcript_summary ?? null;

  logger.debug('buildRow charging data', {
    conversation_id:      listItem.conversation_id,
    raw_cost:             meta?.cost,
    raw_llm_charge:       charging?.llm_charge,
    raw_llm_price:        charging?.llm_price,
    tokens_in:            tokensIn,
    tokens_out:           tokensOut,
    charging_keys:        Object.keys(charging),
    meta_keys:            Object.keys(meta),
    has_analysis:         Object.keys(analysis).length > 0,
    has_data_coll:        Object.keys(dataResults).length > 0,
    kb_question_list:     kbQuestionList     ? 'present' : null,
    non_kb_question_list: nonKbQuestionList  ? 'present' : null,
  });

  return {
    conversation_id: listItem.conversation_id,
    agent_db_id:     agentDbId,
    agent_el_id:     agentElId || null,
    status:          detail?.status || listItem?.status || null,
    start_time_unix: meta?.start_time_unix_secs || listItem?.metadata?.start_time_unix_secs || null,
    duration_secs:   meta?.call_duration_secs   || listItem?.metadata?.call_duration_secs   || null,
    user_name:       extractUserName(detail, tr),

    // jsonb columns
    transcript: tr.length ? tr : [],
    metadata:   Object.keys(meta).length ? meta : {},

    // ── Cost fields ───────────────────────────────────────
    cost:      meta?.cost           != null ? Number(meta.cost)           : null,
    llm_cost:  charging?.llm_charge != null ? Number(charging.llm_charge) : null,
    llm_price: charging?.llm_price  != null ? Number(charging.llm_price)  : null,

    // ── Analysis fields ───────────────────────────────────
    transcript_summary:   transcriptSummary,
    primary_question:     primaryQuestion,
    kb_question_list:     kbQuestionList,
    non_kb_question_list: nonKbQuestionList,

    synced_at: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
/**
 * Extract user name from dynamic variables or transcript greeting.
 */
function extractUserName(detail, transcript) {
  const dv = detail?.conversation_initiation_client_data?.dynamic_variables;
  if (dv) {
    if (dv.user_name) return dv.user_name;
    for (const k of Object.keys(dv)) {
      if (k.toLowerCase().includes('name') || k.toLowerCase().includes('user')) {
        if (dv[k] && typeof dv[k] === 'string' && dv[k].length < 40) return dv[k];
      }
    }
  }
  for (const t of (transcript || []).slice(0, 20)) {
    if (t.role === 'agent' && t.message) {
      const m = t.message.match(/\b(?:hey|hello|hi)\s+([A-Z][a-z]{1,30})\b/i);
      if (m) return m[1];
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
/**
 * Read all stored conversations for an agent from DB.
 */
async function getConversations(agentDbId, options = {}) {
  const { limit = 500, offset = 0 } = options;

  const { data, error, count } = await supabase
    .from('conversations')
    .select('*', { count: 'exact' })
    .eq('agent_db_id', agentDbId)
    .order('start_time_unix', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) throw Errors.database('Failed to read conversations', { err: error.message });

  return { conversations: data || [], total: count || 0 };
}

// ═══════════════════════════════════════════════════════════════
//  VAPI SYNC
// ═══════════════════════════════════════════════════════════════

/**
 * Sync conversations from Vapi for a given agent.
 * Uses ISO date-based delta sync (Vapi uses createdAtGt filter).
 */
async function syncVapiConversations(agentDbId, assistantId, apiKey) {
  if (activeSyncs.has(agentDbId)) {
    throw Errors.badRequest('A sync is already in progress for this agent. Please wait for it to finish.');
  }

  activeSyncs.add(agentDbId);
  try {
    return await _syncVapiInner(agentDbId, assistantId, apiKey);
  } finally {
    activeSyncs.delete(agentDbId);
  }
}

async function _syncVapiInner(agentDbId, assistantId, apiKey) {
  logger.info('Starting Vapi conversation sync', { agentDbId, assistantId });

  // ── Step 1: Delta-sync checkpoint ────────────────────────
  const { data: latest, error: latestErr } = await supabase
    .from('conversations')
    .select('start_time_unix')
    .eq('agent_db_id', agentDbId)
    .order('start_time_unix', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestErr) throw Errors.database('Could not read conversation cache', { err: latestErr.message });

  // Convert unix timestamp to ISO for Vapi's createdAtGt filter
  const stopBeforeISO = latest?.start_time_unix
    ? new Date(latest.start_time_unix * 1000).toISOString()
    : null;

  logger.info('Vapi sync checkpoint', {
    agentDbId,
    stopBeforeISO: stopBeforeISO || 'none — first sync',
  });

  // ── Step 2: Fetch calls from Vapi ────────────────────────
  // Vapi's list endpoint already returns full call data including
  // transcript, costs, analysis — no separate detail fetch needed!
  const newCalls = await vapi.fetchAllCalls(apiKey, assistantId, stopBeforeISO);

  if (!newCalls.length) {
    logger.info('Vapi sync complete — no new calls', { agentDbId });
    const { count } = await supabase
      .from('conversations')
      .select('*', { count: 'exact', head: true })
      .eq('agent_db_id', agentDbId);
    return { newCount: 0, totalCount: count || 0, lastSyncedAt: new Date().toISOString() };
  }

  logger.info(`Processing ${newCalls.length} new Vapi calls`, { agentDbId });

  // ── Step 3: For calls that might be missing full detail, fetch individually
  const detailedCalls = [];
  for (let i = 0; i < newCalls.length; i += DETAIL_BATCH_SIZE) {
    const batch = newCalls.slice(i, i + DETAIL_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(c => {
        // If the call already has messages/transcript, use it as-is
        if (c.messages && c.messages.length > 0) {
          return Promise.resolve(c);
        }
        // Otherwise fetch full detail
        return vapi.fetchCallDetail(apiKey, c.id);
      })
    );

    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === 'fulfilled' && r.value) {
        detailedCalls.push(r.value);
      } else {
        logger.warn('Failed to process Vapi call', {
          callId: batch[j].id,
          reason: r.reason?.message || 'unknown',
        });
        // Still push the list-level data
        detailedCalls.push(batch[j]);
      }
    }

    if (i + DETAIL_BATCH_SIZE < newCalls.length) {
      await sleep(DETAIL_BATCH_DELAY_MS);
    }
  }

  // ── Step 4: Build rows and upsert ─────────────────────────
  const rows = detailedCalls.map(call => buildVapiRow(agentDbId, assistantId, call));

  if (rows.length > 0) {
    const sample = rows[0];
    logger.info('Vapi sample row (first call):', {
      conversation_id:   sample.conversation_id,
      cost:              sample.cost,
      has_transcript:    sample.transcript?.length > 0,
      summary:           sample.transcript_summary ? 'present' : null,
      end_reason:        sample.end_reason,
      success:           sample.success_evaluation,
    });
  }

  const { error: upsertErr } = await supabase
    .from('conversations')
    .upsert(rows, { onConflict: 'conversation_id' });

  if (upsertErr) throw Errors.database('Failed to save Vapi conversations', { err: upsertErr.message });

  // ── Step 5: Update agents.last_synced_at ──────────────────
  await supabase
    .from('agents')
    .update({ last_synced_at: new Date().toISOString() })
    .eq('id', agentDbId);

  // ── Step 6: Return summary ────────────────────────────────
  const { count: totalCount } = await supabase
    .from('conversations')
    .select('*', { count: 'exact', head: true })
    .eq('agent_db_id', agentDbId);

  logger.info('Vapi sync complete', { agentDbId, newCount: rows.length, totalCount });

  return {
    newCount:     rows.length,
    totalCount:   totalCount || 0,
    lastSyncedAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
/**
 * Builds one DB row from a Vapi call object.
 * Normalises Vapi's format to match the existing conversations table schema.
 */
function buildVapiRow(agentDbId, assistantId, call) {
  // ── Timestamps ─────────────────────────────────────────────
  const startedAt = call.startedAt ? new Date(call.startedAt) : null;
  const endedAt   = call.endedAt   ? new Date(call.endedAt)   : null;
  const startUnix = startedAt ? Math.floor(startedAt.getTime() / 1000) : null;
  const durationSecs = (startedAt && endedAt)
    ? Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)
    : null;

  // ── Transcript normalisation ───────────────────────────────
  // Vapi uses 'bot' for agent, and includes 'system' messages (the prompt)
  // We filter out system messages and map 'bot' → 'agent'
  const rawMessages = call.messages || call.artifact?.messages || [];
  const transcript = rawMessages
    .filter(m => m.role !== 'system') // Remove the system prompt
    .map(m => ({
      role:              m.role === 'bot' ? 'agent' : m.role,
      message:           m.message || m.content || '',
      time_in_call_secs: m.secondsFromStart != null ? Math.round(m.secondsFromStart) : null,
    }));

  // ── Cost extraction ────────────────────────────────────────
  const costs       = call.costs || [];
  const totalCost   = call.cost || call.costBreakdown?.total || costs.reduce((s, c) => s + (c.cost || 0), 0);
  const llmCostItem = costs.find(c => c.type === 'model');
  const llmCost     = llmCostItem?.cost || call.costBreakdown?.llm || null;

  // ── Analysis ───────────────────────────────────────────────
  const analysis = call.analysis || {};
  const summary  = analysis.summary || call.summary || null;
  const successEval = analysis.successEvaluation;

  // ── User name extraction ───────────────────────────────────
  const userName = extractVapiUserName(call, transcript);

  // ── Performance metrics ────────────────────────────────────
  const perfMetrics = call.artifact?.performanceMetrics || null;

  return {
    conversation_id:     call.id,
    agent_db_id:         agentDbId,
    agent_el_id:         assistantId,
    platform:            'vapi',
    status:              call.status || 'ended',
    start_time_unix:     startUnix,
    duration_secs:       durationSecs,
    user_name:           userName,

    // jsonb columns
    transcript:          transcript.length ? transcript : [],
    metadata:            {
      type:              call.type || null,
      endedReason:       call.endedReason || null,
      costBreakdown:     call.costBreakdown || null,
      performanceMetrics: perfMetrics,
      recordingUrl:      call.recordingUrl || null,
      stereoRecordingUrl: call.stereoRecordingUrl || null,
      customer:          call.customer || null,
    },

    // ── Cost fields ──────────────────────────────────────────
    cost:                totalCost != null ? Number(totalCost) : null,
    llm_cost:            llmCost  != null ? Number(llmCost)   : null,
    llm_price:           null, // Vapi doesn't have a separate llm_price

    // ── Analysis fields ─────────────────────────────────────
    transcript_summary:   summary,
    primary_question:     null, // Vapi doesn't have this natively
    kb_question_list:     null,
    non_kb_question_list: null,

    // ── Vapi-specific fields ────────────────────────────────
    end_reason:           call.endedReason || null,
    success_evaluation:   successEval === 'true' ? true
                        : successEval === 'false' ? false : null,
    recording_url:        call.recordingUrl || call.artifact?.recordingUrl || null,
    stereo_recording_url: call.stereoRecordingUrl || call.artifact?.stereoRecordingUrl || null,
    cost_breakdown:       call.costBreakdown || null,
    performance_metrics:  perfMetrics,

    synced_at: new Date().toISOString(),
  };
}

/**
 * Extract user name from Vapi call data.
 * Vapi stores customer info in call.customer and call.metadata.
 */
function extractVapiUserName(call, transcript) {
  // Check customer object
  if (call.customer?.name) return call.customer.name;
  if (call.customer?.number) return call.customer.number;

  // Check metadata for any name-like field
  const meta = call.metadata;
  if (meta && typeof meta === 'object') {
    for (const k of Object.keys(meta)) {
      if (k.toLowerCase().includes('name') || k.toLowerCase().includes('user')) {
        if (meta[k] && typeof meta[k] === 'string' && meta[k].length < 40) return meta[k];
      }
    }
  }

  // Check variableValues for user name
  const vars = call.artifact?.variableValues || call.assistantOverrides?.variableValues;
  if (vars && typeof vars === 'object') {
    for (const k of Object.keys(vars)) {
      if (k.toLowerCase().includes('name') || k.toLowerCase().includes('user')) {
        if (typeof vars[k] === 'string' && vars[k].length < 40) return vars[k];
      }
    }
  }

  // Fall back to transcript greeting scan (same as ElevenLabs)
  for (const t of (transcript || []).slice(0, 20)) {
    if (t.role === 'agent' && t.message) {
      const m = t.message.match(/\b(?:hey|hello|hi)\s+([A-Z][a-z]{1,30})\b/i);
      if (m) return m[1];
    }
  }

  return null;
}

// ═══════════════════════════════════════════════════════════════
//  UNIFIED SYNC DISPATCHER
// ═══════════════════════════════════════════════════════════════

/**
 * Sync conversations for any agent, automatically detecting the platform.
 * Reads the agent record from DB to determine platform and dispatch.
 */
async function syncByPlatform(agentDbId, user) {
  // Fetch agent with platform info
  const { data: agent, error } = await supabase
    .from('agents')
    .select('id, name, agent_id, api_key, platform, last_synced_at')
    .eq('id', agentDbId)
    .single();

  if (error || !agent) throw Errors.notFound('Agent not found.');

  if (!agent.api_key && agent.platform !== 'vapi') {
    throw Errors.badRequest('This agent has no API key configured. Add one in the dashboard first.');
  }

  const platform = agent.platform || 'elevenlabs';
  logger.info('Sync dispatching by platform', { agentDbId, platform, agentName: agent.name });

  switch (platform) {
    case 'vapi': {
      // For Vapi, use the env-level API key if agent doesn't have one
      const apiKey = agent.api_key || process.env.VAPI_API_KEY;
      if (!apiKey) throw Errors.badRequest('No Vapi API key configured.');
      return syncVapiConversations(agentDbId, agent.agent_id, apiKey);
    }
    case 'elevenlabs':
    default:
      if (!agent.api_key) throw Errors.badRequest('This agent has no API key configured.');
      return syncConversations(agentDbId, agent.agent_id, agent.api_key);
  }
}

module.exports = {
  syncConversations,
  syncVapiConversations,
  syncByPlatform,
  getConversations,
  buildRow,
  buildVapiRow,
};