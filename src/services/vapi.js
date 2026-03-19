// src/services/vapi.js
// ─────────────────────────────────────────────────────────────
//  All direct calls to the Vapi REST API live here.
//  Mirrors the structure of elevenlabs.js for consistency.
//
//  Vapi API docs: https://docs.vapi.ai/api-reference
//  Auth: Bearer token via Authorization header
//  Base URL: https://api.vapi.ai
// ─────────────────────────────────────────────────────────────

const fetch = require('node-fetch');
const logger = require('../utils/logger');
const { Errors } = require('../utils/errors');

const BASE = 'https://api.vapi.ai';

// ── Internal helper ───────────────────────────────────────────
async function vapiFetch(path, apiKey, options = {}) {
  const url = `${BASE}${path}`;
  logger.debug('Vapi request', { url, method: options.method || 'GET' });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout

  let res;
  try {
    res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
  } catch (networkErr) {
    clearTimeout(timeoutId);
    if (networkErr.name === 'AbortError') {
      logger.error('Vapi request timed out', { url });
      throw Errors.elevenlabs( // reuse same error type for external API errors
        'Vapi API request timed out after 30 seconds. Please try again.',
        { originalError: 'AbortError', url }
      );
    }
    logger.error('Vapi network error', { url, err: networkErr.message });
    throw Errors.elevenlabs(
      'Could not reach Vapi API — check your network connection.',
      { originalError: networkErr.message }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  // Non-2xx response
  if (!res.ok) {
    let body = {};
    try { body = await res.json(); } catch { /* ignore parse errors */ }

    const msg = body?.message || body?.error || `Vapi API error ${res.status}`;
    logger.warn('Vapi non-OK response', { url, status: res.status, body });

    if (res.status === 401) throw Errors.elevenlabs('Invalid Vapi API key.', { status: 401 });
    if (res.status === 403) throw Errors.elevenlabs('Vapi API key lacks permission for this action.', { status: 403 });
    if (res.status === 404) throw Errors.notFound(`Vapi resource not found: ${path}`);
    if (res.status === 429) throw Errors.tooMany('Vapi rate limit hit. Please wait and retry.');
    throw Errors.elevenlabs(msg, { status: res.status, body });
  }

  const data = await res.json();
  logger.debug('Vapi response OK', { url, status: res.status });
  return data;
}

// ── Public API ────────────────────────────────────────────────

/**
 * Fetch one page of calls from Vapi.
 * @param {string} apiKey       - Vapi Bearer token
 * @param {string} [assistantId] - Filter by assistant ID
 * @param {string} [cursor]     - Pagination cursor
 * @param {number} [limit]      - Max results (default 100)
 * @param {string} [createdAtGt] - ISO date string — only calls after this
 */
async function fetchCallPage(apiKey, assistantId = null, cursor = null, limit = 100, createdAtGt = null) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (assistantId) params.append('assistantId', assistantId);
  if (cursor)      params.append('cursor', cursor);
  if (createdAtGt) params.append('createdAtGt', createdAtGt);

  // Vapi returns an array directly, not wrapped in an object
  const data = await vapiFetch(`/call?${params}`, apiKey);
  return data;
}

/**
 * Fetch ALL calls for an assistant, following pagination.
 * Stops early when it encounters a call older than `stopBeforeISO`.
 *
 * @param {string} apiKey
 * @param {string} assistantId
 * @param {string|null} stopBeforeISO - ISO timestamp; stop when we hit older calls
 * @param {number} maxPages           - Safety cap (default 20 = up to 2000 calls)
 */
async function fetchAllCalls(apiKey, assistantId, stopBeforeISO = null, maxPages = 20) {
  const allCalls = [];
  let cursor  = null;
  let page    = 0;
  let stopped = false;

  const MAX_CALLS = 2000; // safety cap

  logger.info('Starting Vapi call fetch', {
    assistantId,
    stopBeforeISO: stopBeforeISO || 'none — first sync',
  });

  do {
    // Use createdAtGt for the first page if we have a checkpoint
    const data = await fetchCallPage(
      apiKey,
      assistantId,
      cursor,
      100,
      page === 0 ? stopBeforeISO : null
    );

    // Vapi returns an array of call objects
    const calls = Array.isArray(data) ? data : (data.calls || data.results || []);

    if (!calls.length) break;

    for (const call of calls) {
      // Filter out calls that are still in progress
      if (call.status !== 'ended') continue;

      // If we have a checkpoint, skip calls at or before it
      if (stopBeforeISO && call.createdAt) {
        const callTime = new Date(call.createdAt).getTime();
        const stopTime = new Date(stopBeforeISO).getTime();
        if (callTime <= stopTime) {
          stopped = true;
          break;
        }
      }

      allCalls.push(call);

      if (allCalls.length >= MAX_CALLS) {
        logger.warn('Hit Vapi call safety cap', { max: MAX_CALLS, assistantId });
        stopped = true;
        break;
      }
    }

    if (stopped) break;

    // Vapi uses different cursor patterns — check multiple possibilities
    cursor = data.nextCursor || data.next_cursor || null;

    // If data is an array (no wrapper), there's no cursor — we got all results
    if (Array.isArray(data)) cursor = null;

    page++;

    if (cursor && page < maxPages) await sleep(100);

  } while (cursor && page < maxPages);

  logger.info('Vapi fetch complete', {
    assistantId,
    totalFetched: allCalls.length,
    pages: page,
    stoppedEarly: stopped,
  });

  return allCalls;
}

/**
 * Fetch the full detail of a single call.
 * Vapi's /call endpoint already returns full data including
 * transcript, costs, analysis, and performance metrics.
 * But /call/{id} can have additional enriched data.
 *
 * @param {string} apiKey
 * @param {string} callId
 */
async function fetchCallDetail(apiKey, callId) {
  return vapiFetch(`/call/${callId}`, apiKey);
}

/**
 * List all assistants (for verifying API key and listing agents).
 * @param {string} apiKey
 */
async function listAssistants(apiKey) {
  return vapiFetch('/assistant', apiKey);
}

// ─────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = {
  fetchCallPage,
  fetchAllCalls,
  fetchCallDetail,
  listAssistants,
};
