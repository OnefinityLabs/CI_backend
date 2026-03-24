// src/routes/poc.js
// ─────────────────────────────────────────────────────────────
//  POC API routes — no auth for development speed.
//  All endpoints under /api/poc/
// ─────────────────────────────────────────────────────────────

const express = require('express');
const multer  = require('multer');
const fs      = require('fs');
const os      = require('os');
const router  = express.Router();

const logger = require('../utils/logger');
const { asyncHandler } = require('../utils/errors');
const { getTenantConfig } = require('../services/tenantConfig');

const {
  ingestCSV,
  getAnalysisStatus,
  getCalls,
  getKpis,
  getChartData,
  searchCalls,
  getIngestStats,
  aggregateAgent,
} = require('../services/pocDataService');

const {
  processAgentCalls,
} = require('../services/analyticsEngine');

// ── File upload config (temp directory) ──────────────────────
const upload = multer({ dest: os.tmpdir() });

// ═══════════════════════════════════════════════════════════════
// POST ENDPOINTS — Data pipeline triggers
// ═══════════════════════════════════════════════════════════════

/**
 * POST /api/poc/ingest/:agentKey
 * Upload a CSV file and ingest all rows into poc_call_records
 * Content-Type: multipart/form-data
 * Body: file (CSV), tenantId (optional, defaults to 'finserve-lending')
 */
router.post('/ingest/:agentKey', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      error: { code: 'NO_FILE', message: 'No file uploaded. Send CSV as multipart field named "file".' },
    });
  }

  const { agentKey } = req.params;
  const tenantId = req.body.tenantId || 'finserve-lending';

  logger.info(`[POC] Ingest started: agent=${agentKey}, file=${req.file.originalname}, size=${req.file.size}`);

  try {
    const stats = await ingestCSV(req.file.path, agentKey, tenantId);

    res.json({
      success: true,
      data: {
        filename: req.file.originalname,
        ...stats,
      },
    });
  } finally {
    // Clean up uploaded file
    if (req.file.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
  }
}));

/**
 * POST /api/poc/process/:agentKey
 * Transcribe + analyze all pending calls
 * Query params:
 *   ?limit=20    — process only N calls (for testing)
 *   ?force=true  — re-process already-analyzed calls
 */
router.post('/process/:agentKey', asyncHandler(async (req, res) => {
  const { agentKey } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';
  const limit    = parseInt(req.query.limit || '9999', 10);
  const force    = req.query.force === 'true';

  logger.info(`[POC] Processing started: agent=${agentKey}, limit=${limit}, force=${force}`);

  // Run in background — respond immediately
  res.json({
    success: true,
    data: {
      message: `Processing started for ${agentKey}. Use GET /api/poc/agent/${agentKey}/status to track progress.`,
      limit,
      force,
    },
  });

  // Process asynchronously after responding
  try {
    const result = await processAgentCalls(agentKey, tenantId, { limit, force });
    logger.info(`[POC] Processing complete for ${agentKey}`, result);
  } catch (err) {
    logger.error(`[POC] Processing failed for ${agentKey}`, { error: err.message });
  }
}));

/**
 * POST /api/poc/aggregate/:agentKey
 * Recompute KPIs and chart data from analyzed calls
 */
router.post('/aggregate/:agentKey', asyncHandler(async (req, res) => {
  const { agentKey } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  logger.info(`[POC] Aggregation started: agent=${agentKey}`);

  const result = await aggregateAgent(agentKey, tenantId);

  res.json({
    success: true,
    data: result,
  });
}));

// ═══════════════════════════════════════════════════════════════
// GET ENDPOINTS — Serve data to frontend
// ═══════════════════════════════════════════════════════════════

/**
 * GET /api/poc/agents
 * List all agents with summary KPIs
 */
router.get('/agents', asyncHandler(async (req, res) => {
  const tenantId = req.query.tenantId || 'finserve-lending';

  // Return configured agents from tenant config
  const config = getTenantConfig(tenantId);
  const agents = [];

  for (const [key, agentConfig] of Object.entries(config.agent_map)) {
    // Try to get computed analytics
    const kpis = await getKpis(key, tenantId);
    const status = await getAnalysisStatus(key, tenantId);

    agents.push({
      id: key,
      name: agentConfig.label,
      direction: agentConfig.direction,
      sector: config.sector_badge,
      isLive: true,
      kpis: kpis ? {
        totalCalls: kpis.total_calls,
        answered: kpis.calls_answered,
        fcrRate: kpis.fcr_rate,
        avgSentiment: kpis.avg_sentiment_score,
        conversionRate: kpis.conversion_rate,
        analysisProgress: kpis.analysis_pct,
      } : null,
      status,
    });
  }

  res.json({ success: true, data: agents });
}));

/**
 * GET /api/poc/agent/:key
 * Full detail for one agent
 */
router.get('/agent/:key', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  const [kpis, charts, calls, status] = await Promise.all([
    getKpis(key, tenantId),
    getChartData(key, tenantId),
    getCalls(key, tenantId, { page: 1, limit: 25 }),
    getAnalysisStatus(key, tenantId),
  ]);

  res.json({
    success: true,
    data: { kpis, charts, recentCalls: calls, status },
  });
}));

/**
 * GET /api/poc/agent/:key/kpis
 * KPI strip values
 */
router.get('/agent/:key/kpis', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  const kpis = await getKpis(key, tenantId);

  if (!kpis) {
    return res.json({
      success: true,
      data: null,
      message: 'No analytics computed yet. Run POST /aggregate first.',
    });
  }

  res.json({ success: true, data: kpis });
}));

/**
 * GET /api/poc/agent/:key/charts
 * All chart data (frontend slices for display)
 */
router.get('/agent/:key/charts', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  const charts = await getChartData(key, tenantId);

  if (!charts) {
    return res.json({
      success: true,
      data: null,
      message: 'No analytics computed yet. Run POST /aggregate first.',
    });
  }

  res.json({ success: true, data: charts });
}));

/**
 * GET /api/poc/agent/:key/calls
 * Paginated calls table
 * Query params: ?page=1&limit=25&direction=inbound
 */
router.get('/agent/:key/calls', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId  = req.query.tenantId || 'finserve-lending';
  const page      = parseInt(req.query.page || '1', 10);
  const limit     = parseInt(req.query.limit || '25', 10);
  const direction = req.query.direction || null;

  const result = await getCalls(key, tenantId, { page, limit, direction });

  res.json({ success: true, data: result });
}));

/**
 * GET /api/poc/agent/:key/status
 * Analysis progress (for frontend polling)
 */
router.get('/agent/:key/status', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  const status = await getAnalysisStatus(key, tenantId);

  res.json({ success: true, data: status });
}));

/**
 * GET /api/poc/agent/:key/search
 * Search conversations by keyword
 * Query params: ?q=keyword&direction=inbound&limit=20
 */
router.get('/agent/:key/search', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId  = req.query.tenantId || 'finserve-lending';
  const q         = req.query.q;
  const direction = req.query.direction || null;
  const limit     = parseInt(req.query.limit || '20', 10);

  if (!q || q.trim().length < 2) {
    return res.status(400).json({
      success: false,
      error: { code: 'QUERY_TOO_SHORT', message: 'Search query must be at least 2 characters.' },
    });
  }

  const results = await searchCalls(key, tenantId, q.trim(), { direction, limit });

  res.json({ success: true, data: results, query: q, count: results.length });
}));

/**
 * GET /api/poc/agent/:key/stats
 * Ingest statistics (total, queued, skipped breakdown)
 */
router.get('/agent/:key/stats', asyncHandler(async (req, res) => {
  const { key } = req.params;
  const tenantId = req.query.tenantId || 'finserve-lending';

  const stats = await getIngestStats(key, tenantId);

  res.json({ success: true, data: stats });
}));

/**
 * GET /api/poc/health
 * POC-specific health check
 */
router.get('/health', (req, res) => {
  res.json({
    success: true,
    service: 'conviq-poc',
    timestamp: new Date().toISOString(),
    config: {
      whisper_endpoint: process.env.WHISPER_ENDPOINT ? '✅ configured' : '❌ missing',
      gpt_endpoint:     process.env.AZURE_OPENAI_ENDPOINT ? '✅ configured' : '❌ missing',
      data_source:      process.env.DATA_SOURCE || 'csv',
    },
  });
});

module.exports = router;
