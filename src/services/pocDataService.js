
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const supabase = require('../utils/supabase');
const logger = require('../utils/logger');
const { getTenantConfig } = require('./tenantConfig');

// ═══════════════════════════════════════════════════════════════
// CSV FORMAT DEFINITIONS
// Auto-detected by checking which columns exist in the uploaded file
// ═══════════════════════════════════════════════════════════════

const CSV_FORMATS = {
  tata_new: {
    detect: (headers) => headers.includes('Call ID') && headers.includes('Recording'),
    cx_call_id: 'Call ID',
    recording_url: 'Recording',
    direction: 'Direction',
    status: 'Call Status',
    customer_number: 'Customer Number',
    customer_name: 'Customer Name',
    agent_number: 'Agent Number',
    agent_name: 'Answered By Agent',
    started_at: 'Call Start Time',
    answered_at: 'Call Answered Time',
    ended_at: 'Call End Time',
    conversation_duration: 'Conversation Duration',
    call_duration: 'Call Duration',
    hangup_reason: 'Hangup Cause',
    agent_hangup: 'Agent Hangup Cause',
    campaign_id: 'Campaign ID',
    campaign_name: 'Campaign Name',
    hold_duration: 'Hold Duration',
    wrap_up_duration: 'Wrap up Duration',
    sla_adherence: 'SLA Adherence',
    call_flow: 'Call Flow',
    inbound_queue: 'Inbound Queue',
    circle: 'Circle',
    operator: 'Operator',
    recording_filename: 'Recording File Name',
  },

  tata_old: {
    detect: (headers) => headers.includes('cx_call_id'),
    cx_call_id: 'cx_call_id',
    recording_url: 'recording_url',
    direction: 'direction',
    status: 'status',
    customer_number: 'customer_number',
    customer_name: null,
    agent_number: 'agent_number',
    agent_name: null,
    started_at: 'started_at',
    answered_at: 'answered_at',
    ended_at: 'ended_at',
    conversation_duration: 'duration_seconds',
    hangup_reason: 'hangup_reason',
    agent_hangup: null,
    campaign_id: null,
    campaign_name: null,
    hold_duration: null,
    wrap_up_duration: null,
    sla_adherence: null,
    call_flow: 'call_flow',
    inbound_queue: null,
    circle: null,
    operator: null,
    recording_filename: null,
    // Old-format specific
    customer_checkin_id: 'customer_checkin_id',
    sub_order_id: 'sub_order_id',
    order_id: 'order_id',
    customer_id: 'customer_id',
    agent_id: 'agent_id',
    smartflo_ref_id: 'smartflo_ref_id',
    smartflo_call_id: 'smartflo_call_id',
    smartflo_uuid: 'smartflo_uuid',
    hangup_reason_code: 'hangup_reason_code',
    hangup_reason_key: 'hangup_reason_key',
  },
};

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

/**
 * Clean a raw CSV value:
 * - null/undefined → null
 * - empty string, "N/A", "-" → null
 * - otherwise → trimmed string
 */
function clean(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '' || trimmed === 'N/A' || trimmed === '-') return null;
    return trimmed;
  }
  return val;
}

/**
 * Detect CSV format by checking header names.
 */
function detectFormat(headers) {
  for (const [name, fmt] of Object.entries(CSV_FORMATS)) {
    if (fmt.detect(headers)) return { name, fmt };
  }
  throw new Error(`Unknown CSV format. First 5 headers: ${headers.slice(0, 5).join(', ')}`);
}

/**
 * Parse HH:MM:SS duration string to integer seconds.
 * Also handles already-integer values from old CSV.
 */
function parseDurationToSeconds(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  const str = String(val).trim();
  if (str === '' || str === 'N/A' || str === '-') return 0;
  const parts = str.split(':');
  if (parts.length === 3) {
    return (parseInt(parts[0], 10) || 0) * 3600
      + (parseInt(parts[1], 10) || 0) * 60
      + (parseInt(parts[2], 10) || 0);
  }
  return parseInt(str, 10) || 0;
}

/**
 * Normalize status values from different CSV formats.
 * tata_new: 'Answered' → 'completed', 'Missed' → 'missed'
 * tata_old: already uses 'completed'/'failed'/'initiated'
 */
function normalizeStatusValue(raw, formatName) {
  const cleaned = clean(raw);
  if (!cleaned) return 'unknown';
  if (formatName === 'tata_new') {
    const map = { 'Answered': 'completed', 'Missed': 'missed', 'Failed': 'failed' };
    return map[cleaned] || cleaned.toLowerCase();
  }
  return cleaned.toLowerCase();
}

// ═══════════════════════════════════════════════════════════════
// NORMALIZE CALL — Format-aware field mapper
// ═══════════════════════════════════════════════════════════════

function normalizeCall(rawRow, formatName, fmt) {
  // Helper to get and clean a field value
  const get = (field) => {
    const colName = fmt[field];
    if (!colName) return null;
    return clean(rawRow[colName]);
  };

  // Strip embedded double-quotes from Call ID
  // csv-parse returns "1773921198.53655" with inner quotes — strip them
  const rawCallId = get('cx_call_id');
  const callId = rawCallId ? String(rawCallId).replace(/"/g, '').trim() : null;

  if (!callId) {
    logger.warn('Row skipped: no Call ID found', { row: JSON.stringify(rawRow).slice(0, 200) });
    return null;
  }

  const durationSeconds = parseDurationToSeconds(get('conversation_duration'));
  const direction = (get('direction') || '').toLowerCase();
  const status = normalizeStatusValue(get('status'), formatName);

  const call = {
    cx_call_id: callId,
    direction,
    status,
    customer_number: get('customer_number') || '',
    customer_name: get('customer_name'),
    agent_number: get('agent_number') || '',
    agent_name: get('agent_name'),
    started_at: get('started_at'),
    answered_at: get('answered_at'),
    ended_at: get('ended_at'),
    duration_seconds: durationSeconds,
    recording_url: get('recording_url'),
    recording_filename: get('recording_filename'),
    hangup_reason: get('hangup_reason'),
    agent_hangup: get('agent_hangup'),
    campaign_id: get('campaign_id'),
    campaign_name: get('campaign_name'),
    circle: get('circle'),
    operator: get('operator'),
    inbound_queue: get('inbound_queue'),
    hold_duration_secs: parseDurationToSeconds(get('hold_duration')),
    wrap_up_secs: parseDurationToSeconds(get('wrap_up_duration')),
    sla_adherence: get('sla_adherence'),
    call_flow: (() => {
      const cf = get('call_flow');
      if (!cf) return null;
      if (typeof cf === 'object') return cf;
      try { return JSON.parse(cf); } catch { return cf; }
    })(),
  };

  // Old format has extra fields
  if (formatName === 'tata_old') {
    call.customer_checkin_id = parseInt(get('customer_checkin_id'), 10) || null;
    call.sub_order_id = parseInt(get('sub_order_id'), 10) || null;
    call.order_id = parseInt(get('order_id'), 10) || null;
    call.customer_id = parseInt(get('customer_id'), 10) || null;
    call.agent_id = parseInt(get('agent_id'), 10) || null;
    call.smartflo_ref_id = get('smartflo_ref_id');
    call.smartflo_call_id = get('smartflo_call_id');
    call.smartflo_uuid = get('smartflo_uuid');
    call.hangup_reason_code = get('hangup_reason_code');
    call.hangup_reason_key = get('hangup_reason_key');
  }

  return call;
}

// ═══════════════════════════════════════════════════════════════
// QUALITY GATE — determines if a call should be transcribed
// ═══════════════════════════════════════════════════════════════

const MIN_DURATION = parseInt(process.env.MIN_CALL_DURATION_SECS || '5', 10);

function qualityCheck(call) {
  if (call.status !== 'completed') {
    return { pass: false, reason: 'not_answered', transcription_status: 'skipped_not_answered' };
  }
  if (!call.recording_url) {
    return { pass: false, reason: 'no_recording', transcription_status: 'no_audio' };
  }
  if (call.duration_seconds === 0) {
    return { pass: false, reason: 'zero_duration', transcription_status: 'no_audio' };
  }
  if (call.duration_seconds <= MIN_DURATION) {
    return { pass: false, reason: 'too_short', transcription_status: 'too_short' };
  }
  return { pass: true, reason: null, transcription_status: 'pending' };
}

// ═══════════════════════════════════════════════════════════════
// INGEST CSV — parse, normalize, quality check, upsert
// ═══════════════════════════════════════════════════════════════

async function ingestCSV(filePath, agentKey, tenantId = 'finserve-lending') {
  logger.info(`Ingesting CSV: ${filePath} for agent=${agentKey}, tenant=${tenantId}`);

  const fileContent = fs.readFileSync(filePath, 'utf-8');
  const rawRows = parse(fileContent, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  });

  if (!rawRows.length) {
    throw new Error('CSV file is empty or has no data rows');
  }

  const headers = Object.keys(rawRows[0]);
  const { name: formatName, fmt } = detectFormat(headers);
  logger.info(`Detected CSV format: ${formatName} | Total rows: ${rawRows.length} | Headers: ${headers.length}`);

  const stats = { total: 0, queued: 0, skipped: 0, errors: 0, skipReasons: {} };
  const BATCH_SIZE = 100;

  for (let i = 0; i < rawRows.length; i += BATCH_SIZE) {
    const chunk = rawRows.slice(i, i + BATCH_SIZE);
    const rows = [];

    for (const rawRow of chunk) {
      stats.total++;
      const call = normalizeCall(rawRow, formatName, fmt);
      if (!call) { stats.errors++; continue; }

      const { pass, reason, transcription_status } = qualityCheck(call);

      call.transcription_status = transcription_status;
      call.skip_reason = reason;
      call.agent_key = agentKey;
      call.tenant_id = tenantId;

      rows.push(call);

      if (pass) {
        stats.queued++;
      } else {
        stats.skipped++;
        stats.skipReasons[reason] = (stats.skipReasons[reason] || 0) + 1;
      }
    }

    if (rows.length > 0) {
      const { error } = await supabase.from('poc_call_records').upsert(rows, {
        onConflict: 'cx_call_id,tenant_id',
        ignoreDuplicates: false,
      });
      if (error) {
        logger.error(`Upsert error at batch ${Math.floor(i / BATCH_SIZE)}`, { error: error.message });
        stats.errors += rows.length;
      }
    }

    // Progress log every 1000 rows
    if (stats.total % 1000 === 0) {
      logger.info(`Ingest progress: ${stats.total}/${rawRows.length} rows...`);
    }
  }

  // Compute repeat contacts after all rows inserted
  await computeRepeatContacts(agentKey, tenantId);

  logger.info('Ingest complete', stats);
  return stats;
}

// ═══════════════════════════════════════════════════════════════
// REPEAT CONTACT DETECTION
// Same customer_number calling within 7 days = repeat
// MUST run at end of ingest (before LLM analysis uses the flag)
// ═══════════════════════════════════════════════════════════════

async function computeRepeatContacts(agentKey, tenantId) {
  logger.info(`Computing repeat contacts for agent=${agentKey}...`);

  const config = getTenantConfig(tenantId);
  const thresholdDays = config.kpi_benchmarks.repeat_contact_threshold || 7;

  const { data: calls, error } = await supabase
    .from('poc_call_records')
    .select('id, customer_number, started_at')
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .eq('status', 'completed')
    .not('started_at', 'is', null)
    .order('started_at', { ascending: true });

  if (error) {
    logger.error('Failed to fetch calls for repeat detection', { error: error.message });
    return;
  }

  const callsByCustomer = {};
  const updates = [];

  for (const call of calls) {
    const num = call.customer_number;
    if (!callsByCustomer[num]) callsByCustomer[num] = [];

    const prev = callsByCustomer[num];
    const isRepeat = prev.some(prevCall => {
      const diff = new Date(call.started_at) - new Date(prevCall.started_at);
      return diff > 0 && diff < thresholdDays * 24 * 60 * 60 * 1000;
    });

    updates.push({ id: call.id, is_repeat_contact: isRepeat });
    callsByCustomer[num].push(call);
  }

  // Batch update repeat flags
  const BATCH = 200;
  for (let i = 0; i < updates.length; i += BATCH) {
    const chunk = updates.slice(i, i + BATCH);
    for (const u of chunk) {
      await supabase.from('poc_call_records')
        .update({ is_repeat_contact: u.is_repeat_contact })
        .eq('id', u.id);
    }
  }

  const repeatCount = updates.filter(u => u.is_repeat_contact).length;
  logger.info(`Repeat contacts: ${repeatCount} of ${updates.length} completed calls flagged`);
}

// ═══════════════════════════════════════════════════════════════
// QUERY FUNCTIONS — serve data to REST API
// ═══════════════════════════════════════════════════════════════

/**
 * Get analysis progress for an agent
 */
async function getAnalysisStatus(agentKey, tenantId) {
  const { data: total } = await supabase
    .from('poc_call_records')
    .select('id', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .eq('transcription_status', 'pending');

  const { data: analyzed } = await supabase
    .from('poc_call_analysis')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId);

  const { data: qualityCalls } = await supabase
    .from('poc_call_records')
    .select('id', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .is('skip_reason', null);

  const totalQ = qualityCalls?.length ?? 0;
  const totalA = analyzed?.length ?? 0;

  // Use count from Supabase response headers
  const { count: pendingCount } = await supabase
    .from('poc_call_records')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .eq('transcription_status', 'pending');

  const { count: analyzedCount } = await supabase
    .from('poc_calls_view')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .not('analyzed_at', 'is', null);

  const { count: qualityCount } = await supabase
    .from('poc_call_records')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .is('skip_reason', null);

  const pct = qualityCount > 0 ? analyzedCount / qualityCount : 0;

  return {
    total_quality: qualityCount,
    total_analyzed: analyzedCount,
    total_pending: pendingCount,
    analysis_pct: Math.round(pct * 100) / 100,
  };
}

/**
 * Get paginated calls for table display
 */
async function getCalls(agentKey, tenantId, options = {}) {
  const { page = 1, limit = 25, direction } = options;
  const offset = (page - 1) * limit;

  let query = supabase
    .from('poc_calls_view')
    .select('cx_call_id, direction, status, customer_number, agent_name, started_at, duration_seconds, sentiment_label, sentiment_score, call_outcome, outreach_outcome, key_topic, primary_intent, customer_emotion, agent_performance, analysis_summary, transcription_status, skip_reason')
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .order('started_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (direction) query = query.eq('direction', direction);

  const { data, error, count } = await query;
  if (error) throw error;

  // Format for display
  const { formatInZone } = require('date-fns-tz');
  const IST = 'Asia/Kolkata';

  const calls = (data || []).map(call => {
    const dMin = Math.floor(call.duration_seconds / 60);
    const dSec = call.duration_seconds % 60;
    const durationStr = dMin > 0 ? `${dMin}m ${dSec}s` : `${dSec}s`;

    let timeStr = '';
    if (call.started_at) {
      try {
        const d = new Date(call.started_at);
        const now = new Date();
        const isToday = d.toDateString() === now.toDateString();
        if (isToday) {
          timeStr = `Today, ${formatInZone(d, IST, 'h:mm a')}`;
        } else {
          timeStr = formatInZone(d, IST, 'MMM d, h:mm a');
        }
      } catch {
        timeStr = call.started_at;
      }
    }

    const displayId = `F-${call.cx_call_id}`;
    const outcome = call.direction === 'outbound' ? call.outreach_outcome : call.call_outcome;

    return {
      id: displayId,
      time: timeStr,
      duration: durationStr,
      direction: call.direction,
      outcome: outcome || call.status,
      sentiment: call.sentiment_label || null,
      sentimentScore: call.sentiment_score,
      topic: call.key_topic || '',
      intent: call.primary_intent || null,
      emotion: call.customer_emotion || null,
      agentPerf: call.agent_performance || null,
      summary: call.analysis_summary || null,
      transcriptionStatus: call.transcription_status,
    };
  });

  return { calls, page, limit };
}

/**
 * Get KPIs for an agent (read from pre-computed analytics table)
 */
async function getKpis(agentKey, tenantId) {
  const { data, error } = await supabase
    .from('poc_agent_analytics')
    .select('*')
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .single();

  if (error || !data) {
    return null; // not computed yet
  }
  return data;
}

/**
 * Get chart data for an agent
 */
async function getChartData(agentKey, tenantId) {
  const kpis = await getKpis(agentKey, tenantId);
  if (!kpis) return null;

  return {
    fcr_by_query_type: kpis.fcr_by_query_type || [],
    volume_by_query_type: kpis.volume_by_query_type || [],
    repeat_trend: kpis.repeat_trend || [],
    escalation_reasons: kpis.escalation_reasons || [],
    outbound_outcomes: kpis.outbound_outcomes || [],
  };
}

/**
 * Search conversations by keyword
 */
async function searchCalls(agentKey, tenantId, query, options = {}) {
  const { direction, limit = 20 } = options;

  let dbQuery = supabase
    .from('poc_calls_view')
    .select('cx_call_id, direction, started_at, duration_seconds, sentiment_label, call_outcome, outreach_outcome, key_topic, transcript_english, agent_name, customer_number, analysis_summary')
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .or(`transcript_english.ilike.%${query}%,key_topic.ilike.%${query}%,analysis_summary.ilike.%${query}%`)
    .order('started_at', { ascending: false })
    .limit(limit);

  if (direction) dbQuery = dbQuery.eq('direction', direction);

  const { data, error } = await dbQuery;
  if (error) throw error;
  return data || [];
}

/**
 * Get ingest stats breakdown
 */
async function getIngestStats(agentKey, tenantId) {
  const { count: totalCount } = await supabase
    .from('poc_call_records')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId);

  const { count: queuedCount } = await supabase
    .from('poc_call_records')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .is('skip_reason', null);

  const { count: skippedCount } = await supabase
    .from('poc_call_records')
    .select('*', { count: 'exact', head: true })
    .eq('agent_key', agentKey)
    .eq('tenant_id', tenantId)
    .not('skip_reason', 'is', null);

  return { total: totalCount, queued: queuedCount, skipped: skippedCount };
}

// ═══════════════════════════════════════════════════════════════
// AGGREGATION — compute KPIs + chart data from analyzed calls
// ═══════════════════════════════════════════════════════════════

async function aggregateAgent(agentKey, tenantId) {
  logger.info(`Aggregating analytics for agent=${agentKey}...`);

  // Supabase default limit is 1000 rows — must paginate to get all
  const allCalls = [];
  const PAGE_SIZE = 1000;
  let from = 0;
  let hasMore = true;

  while (hasMore) {
    const { data, error } = await supabase
      .from('poc_calls_view')
      .select('*')
      .eq('agent_key', agentKey)
      .eq('tenant_id', tenantId)
      .range(from, from + PAGE_SIZE - 1);

    if (error) throw error;
    if (!data || data.length === 0) { hasMore = false; break; }
    allCalls.push(...data);
    from += PAGE_SIZE;
    if (data.length < PAGE_SIZE) hasMore = false;
  }

  if (allCalls.length === 0) {
    logger.warn(`No calls found for aggregation: agent=${agentKey}`);
    return null;
  }

  logger.info(`Aggregating ${allCalls.length} total calls...`);

  const answered = allCalls.filter(c => c.status === 'completed');
  const missed = allCalls.filter(c => c.status === 'missed');
  const quality = allCalls.filter(c => !c.skip_reason);
  const analyzed = allCalls.filter(c => c.analyzed_at);

  const inbound = analyzed.filter(c => c.direction === 'inbound');
  const outbound = analyzed.filter(c => c.direction === 'outbound');

  // ── KPIs ────────────────────────────────────────────────────
  const fcr = inbound.filter(c => c.fcr_eligible).length;
  const fcrRate = inbound.length > 0 ? fcr / inbound.length : 0;

  const repeats = inbound.filter(c => c.is_repeat_contact).length;
  const repeatRate = inbound.length > 0 ? repeats / inbound.length : 0;

  const escalated = inbound.filter(c => c.call_outcome === 'escalated').length;
  const escalationRate = inbound.length > 0 ? escalated / inbound.length : 0;

  const durations = answered.filter(c => c.duration_seconds > 0).map(c => c.duration_seconds);
  const avgHandleTime = durations.length > 0
    ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
    : 0;

  const sentiments = analyzed.filter(c => c.sentiment_score !== null).map(c => c.sentiment_score);
  const avgSentiment = sentiments.length > 0
    ? Math.round((sentiments.reduce((a, b) => a + b, 0) / sentiments.length) * 100) / 100
    : 0;

  // ── Outbound KPIs ──────────────────────────────────────────
  const interested = outbound.filter(c => c.outreach_outcome === 'interested').length;
  const conversionRate = outbound.length > 0 ? interested / outbound.length : 0;
  const callbacks = outbound.filter(c => c.callback_requested).length;
  const callbackRate = outbound.length > 0 ? callbacks / outbound.length : 0;
  const dncCount = outbound.filter(c => c.outreach_outcome === 'do_not_call').length;

  // ── Chart: FCR by Query Type (inbound only) ────────────────
  const intentGroups = {};
  for (const call of inbound) {
    const intent = call.primary_intent || 'unknown';
    if (!intentGroups[intent]) intentGroups[intent] = { total: 0, resolved: 0, escalated: 0 };
    intentGroups[intent].total++;
    if (call.call_outcome === 'resolved' && call.fcr_eligible) intentGroups[intent].resolved++;
    if (call.call_outcome === 'escalated') intentGroups[intent].escalated++;
  }
  const fcrByQueryType = Object.entries(intentGroups).map(([type, g]) => ({
    type,
    rate: g.total > 0 ? Math.round((g.resolved / g.total) * 100) / 100 : 0,
    count: g.total,
    resolved: g.resolved,
    escalated: g.escalated,
  })).sort((a, b) => b.count - a.count);

  // ── Chart: Volume by Query Type ────────────────────────────
  const allIntents = {};
  for (const call of analyzed) {
    const intent = call.direction === 'outbound'
      ? (call.outreach_outcome || 'unknown')
      : (call.primary_intent || 'unknown');
    allIntents[intent] = (allIntents[intent] || 0) + 1;
  }
  const volumeByQueryType = Object.entries(allIntents).map(([type, count]) => ({
    type,
    count,
    percentage: Math.round((count / analyzed.length) * 100),
  })).sort((a, b) => b.count - a.count);

  // ── Chart: Repeat Contact Trend (by day) ───────────────────
  const repeatsByDay = {};
  for (const call of allCalls.filter(c => c.is_repeat_contact && c.started_at)) {
    const day = new Date(call.started_at).toISOString().split('T')[0];
    repeatsByDay[day] = (repeatsByDay[day] || 0) + 1;
  }
  const repeatTrend = Object.entries(repeatsByDay)
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // ── Chart: Escalation Reasons ──────────────────────────────
  const escalationMap = {};
  for (const call of inbound.filter(c => c.call_outcome === 'escalated')) {
    const reasons = call.failure_reasons || [];
    if (Array.isArray(reasons)) {
      for (const r of reasons) {
        const cat = r.category || 'Unspecified';
        escalationMap[cat] = (escalationMap[cat] || 0) + 1;
      }
    }
    if (reasons.length === 0) {
      escalationMap['Unspecified'] = (escalationMap['Unspecified'] || 0) + 1;
    }
  }
  const escalationReasons = Object.entries(escalationMap).map(([reason, count]) => ({
    reason,
    count,
    percentage: escalated > 0 ? Math.round((count / escalated) * 100) : 0,
  })).sort((a, b) => b.count - a.count);

  // ── Chart: Outbound Outcomes ───────────────────────────────
  const outcomeMap = {};
  for (const call of outbound) {
    const oc = call.outreach_outcome || 'unknown';
    outcomeMap[oc] = (outcomeMap[oc] || 0) + 1;
  }
  const outboundOutcomes = Object.entries(outcomeMap).map(([outcome, count]) => ({
    outcome,
    count,
    percentage: outbound.length > 0 ? Math.round((count / outbound.length) * 100) : 0,
  })).sort((a, b) => b.count - a.count);

  // ── UPSERT into poc_agent_analytics ────────────────────────
  const row = {
    agent_key: agentKey,
    tenant_id: tenantId,
    computed_at: new Date().toISOString(),
    total_calls: allCalls.length,
    calls_answered: answered.length,
    calls_missed: missed.length,
    quality_calls: quality.length,
    fcr_rate: Math.round(fcrRate * 100) / 100,
    repeat_contact_rate: Math.round(repeatRate * 100) / 100,
    escalation_rate: Math.round(escalationRate * 100) / 100,
    avg_handle_time_secs: avgHandleTime,
    avg_sentiment_score: avgSentiment,
    conversion_rate: Math.round(conversionRate * 100) / 100,
    callback_rate: Math.round(callbackRate * 100) / 100,
    dnc_count: dncCount,
    fcr_by_query_type: fcrByQueryType,
    volume_by_query_type: volumeByQueryType,
    repeat_trend: repeatTrend,
    escalation_reasons: escalationReasons,
    outbound_outcomes: outboundOutcomes,
    total_analysed: analyzed.length,
    total_transcribed: allCalls.filter(c => c.transcription_status === 'done').length,
    analysis_pct: quality.length > 0
      ? Math.round((analyzed.length / quality.length) * 100) / 100
      : 0,
  };

  const { error: upsertErr } = await supabase
    .from('poc_agent_analytics')
    .upsert(row, { onConflict: 'agent_key,tenant_id' });

  if (upsertErr) throw upsertErr;

  logger.info('Aggregation complete', {
    agentKey,
    totalCalls: allCalls.length,
    analyzed: analyzed.length,
    fcrRate: row.fcr_rate,
  });

  return row;
}

/**
 * Update analysis progress in analytics table (called during batch processing)
 */
async function updateAnalysisProgress(agentKey, tenantId) {
  const status = await getAnalysisStatus(agentKey, tenantId);
  await supabase
    .from('poc_agent_analytics')
    .upsert({
      agent_key: agentKey,
      tenant_id: tenantId,
      total_analysed: status.total_analyzed,
      analysis_pct: status.analysis_pct,
      computed_at: new Date().toISOString(),
    }, { onConflict: 'agent_key,tenant_id' });
}

module.exports = {
  ingestCSV,
  computeRepeatContacts,
  getAnalysisStatus,
  getCalls,
  getKpis,
  getChartData,
  searchCalls,
  getIngestStats,
  aggregateAgent,
  updateAnalysisProgress,
};
