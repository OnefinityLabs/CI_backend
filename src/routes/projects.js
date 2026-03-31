// src/routes/projects.js
// ─────────────────────────────────────────────────────────────
//  Projects + Batches API — no auth for development speed.
//
//  Flow: Project → Batch → call_records → call_analysis → project_analytics
//
//  POST /api/projects                                  create project
//  GET  /api/projects                                  list projects
//  GET  /api/projects/:id                              project detail + batches
//
//  POST /api/projects/:id/batches                      upload CSV → new batch
//  GET  /api/projects/:id/batches                      list batches
//  POST /api/projects/:id/batches/:batchId/process     run analysis
//  POST /api/projects/:id/batches/:batchId/aggregate   recompute KPIs
//  GET  /api/projects/:id/batches/:batchId/status      poll progress
//
//  GET  /api/projects/:id/calls?batch=:batchId         paginated calls
//  GET  /api/projects/:id/analytics?batch=:batchId     KPIs
// ─────────────────────────────────────────────────────────────

const express = require('express');
const multer  = require('multer');
const fs      = require('fs');
const os      = require('os');
const router  = express.Router();

const logger   = require('../utils/logger');
const supabase = require('../utils/supabase');
const { asyncHandler } = require('../utils/errors');

const {
  ingestCSV,
  getCalls,
  aggregateAgent,
} = require('../services/callDataService');

const { processAgentCalls } = require('../services/analyticsEngine');

const upload = multer({ dest: os.tmpdir() });

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

async function fetchProject(projectId) {
  const { data, error } = await supabase
    .from('project')
    .select('*')
    .eq('id', projectId)
    .single();
  if (error || !data) return null;
  return data;
}

// ═══════════════════════════════════════════════════════════════
// PROJECT CRUD
// ═══════════════════════════════════════════════════════════════

/**
 * POST /api/projects
 * Create a new project.
 * Body: { name, description?, project_type_id?, tenant_id, tenant_config_key, project_key, call_types? }
 */
router.post('/', asyncHandler(async (req, res) => {
  const {
    name, description,
    project_type_id,
    tenant_id,
    tenant_config_key,
    project_key,
    call_types,
  } = req.body;

  if (!name || !tenant_id || !tenant_config_key || !project_key) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'MISSING_FIELDS',
        message: 'name, tenant_id, tenant_config_key, and project_key are required',
      },
    });
  }

  const { data, error } = await supabase
    .from('project')
    .insert({
      name,
      description:        description        || null,
      project_type_id:    project_type_id    || null,
      tenant_id,
      tenant_config_key,
      project_key,
      call_types:         call_types         || null,
      active_flag:        true,
    })
    .select()
    .single();

  if (error) throw error;

  logger.info(`[Projects] Created: id=${data.id}, name=${name}, agent=${project_key}, tenant=${tenant_config_key}`);
  res.status(201).json({ success: true, data });
}));

/**
 * GET /api/projects
 * List all projects, optionally filtered by tenantId.
 */
router.get('/', asyncHandler(async (req, res) => {
  const { tenantId } = req.query;

  let query = supabase
    .from('project')
    .select(`
      id, name, description, project_key, tenant_config_key,
      call_types, active_flag, created_at,
      project_types ( name ),
      cdr_batch ( id, label, status, call_count, created_at )
    `)
    .order('created_at', { ascending: false });

  if (tenantId) query = query.eq('tenant_id', tenantId);

  const { data, error } = await query;
  if (error) throw error;

  res.json({ success: true, data: data || [] });
}));

/**
 * GET /api/projects/:projectId
 * Single project with all its batches.
 */
router.get('/:projectId', asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  const { data, error } = await supabase
    .from('project')
    .select(`
      *,
      project_types ( name, description ),
      cdr_batch ( id, label, status, call_count, queued_count, skipped_count,
                  date_from, date_to, source, original_filename, created_at )
    `)
    .eq('id', projectId)
    .single();

  if (error || !data) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  res.json({ success: true, data });
}));

// ═══════════════════════════════════════════════════════════════
// BATCH MANAGEMENT
// ═══════════════════════════════════════════════════════════════

/**
 * POST /api/projects/:projectId/batches
 * Upload a CSV → create a new batch → ingest all call rows.
 * multipart/form-data: file (CSV), label? (string), source? (string)
 */
router.post('/:projectId/batches', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      error: { code: 'NO_FILE', message: 'No CSV file. Send as multipart field "file".' },
    });
  }

  const { projectId } = req.params;
  const { label, source } = req.body;

  // 1. Verify project exists and get its config keys
  const project = await fetchProject(projectId);
  if (!project) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  // 2. Create the batch row in DB (status=ingesting while we parse the CSV)
  const { data: batch, error: batchErr } = await supabase
    .from('cdr_batch')
    .insert({
      project_id:        parseInt(projectId),
      label:             label || `Batch ${new Date().toLocaleDateString('en-IN')}`,
      status:            'ingesting',
      source:            source || 'csv',
      original_filename: req.file.originalname,
    })
    .select()
    .single();

  if (batchErr) throw batchErr;

  logger.info(`[Projects] Batch ${batch.id} created for project ${projectId} — ingesting ${req.file.originalname}`);

  try {
    // 3. Ingest CSV — stamps every call row with project_id + batch_id
    const stats = await ingestCSV(
      req.file.path,
      project.project_key,
      project.tenant_config_key,
      { projectId: parseInt(projectId), batchId: batch.id }
    );

    // 4. Update batch with final counts and flip status → pending (ready for analysis)
    await supabase
      .from('cdr_batch')
      .update({
        status:        'pending',
        call_count:    stats.total,
        queued_count:  stats.queued,
        skipped_count: stats.skipped,
      })
      .eq('id', batch.id);

    logger.info(`[Projects] Batch ${batch.id} ingest complete`, stats);

    res.status(201).json({
      success: true,
      data: {
        batch_id:  batch.id,
        label:     batch.label,
        project_id: parseInt(projectId),
        total:     stats.total,
        queued:    stats.queued,
        skipped:   stats.skipped,
        message: `Batch ready. Run POST /api/projects/${projectId}/batches/${batch.id}/process to start analysis.`,
      },
    });

  } catch (err) {
    // Mark batch failed if ingest crashes so it doesn't appear as pending forever
    await supabase.from('cdr_batch').update({ status: 'failed' }).eq('id', batch.id);
    throw err;
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
  }
}));

/**
 * GET /api/projects/:projectId/batches
 * List all batches for a project (newest first).
 */
router.get('/:projectId/batches', asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  const { data, error } = await supabase
    .from('cdr_batch')
    .select('*')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false });

  if (error) throw error;

  res.json({ success: true, data: data || [] });
}));

// ═══════════════════════════════════════════════════════════════
// BATCH PROCESSING (Whisper + GPT pipeline)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /api/projects/:projectId/batches/:batchId/process
 * Start Whisper transcription + GPT analysis for all calls in the batch.
 * Responds immediately; processing runs in background.
 * Query: ?force=true to re-process already-analyzed calls
 */
router.post('/:projectId/batches/:batchId/process', asyncHandler(async (req, res) => {
  const { projectId, batchId } = req.params;
  const limit = parseInt(req.query.limit || '9999', 10);
  const force = req.query.force === 'true';

  const project = await fetchProject(projectId);
  if (!project) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  // Verify batch belongs to this project
  const { data: batch } = await supabase
    .from('cdr_batch')
    .select('id, label, status, queued_count')
    .eq('id', batchId)
    .eq('project_id', projectId)
    .single();

  if (!batch) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Batch not found for this project' } });
  }

  // Mark as analyzing
  await supabase.from('cdr_batch').update({ status: 'analyzing' }).eq('id', batchId);

  // Respond immediately — don't wait for processing
  res.json({
    success: true,
    data: {
      message:  `Analysis started for "${batch.label}". Poll status to track progress.`,
      batch_id: parseInt(batchId),
      queued:   batch.queued_count,
      limit,
      force,
    },
  });

  // Background: transcribe → analyze → aggregate
  try {
    const result = await processAgentCalls(
      project.project_key,
      project.tenant_config_key,
      { limit, force, batchId: parseInt(batchId) }
    );

    await aggregateAgent(
      project.project_key,
      project.tenant_config_key,
      { batchId: parseInt(batchId), projectId: parseInt(projectId) }
    );

    await supabase.from('cdr_batch').update({ status: 'ready' }).eq('id', batchId);
    logger.info(`[Projects] Batch ${batchId} complete`, result);
  } catch (err) {
    await supabase.from('cdr_batch').update({ status: 'failed' }).eq('id', batchId);
    logger.error(`[Projects] Batch ${batchId} failed`, { error: err.message });
  }
}));

/**
 * GET /api/projects/:projectId/batches/:batchId/status
 * Live progress: how many calls analyzed vs total queued.
 */
router.get('/:projectId/batches/:batchId/status', asyncHandler(async (req, res) => {
  const { batchId } = req.params;

  const { data: batch } = await supabase
    .from('cdr_batch')
    .select('*')
    .eq('id', batchId)
    .single();

  if (!batch) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Batch not found' } });
  }

  const { count: analyzedCount } = await supabase
    .from('calls_view')
    .select('*', { count: 'exact', head: true })
    .eq('batch_id', batchId)
    .not('analyzed_at', 'is', null);

  const total    = batch.queued_count || 0;
  const analyzed = analyzedCount || 0;
  const pct      = total > 0 ? Math.round((analyzed / total) * 100) / 100 : 0;

  res.json({
    success: true,
    data: {
      batch_id:  batch.id,
      label:     batch.label,
      status:    batch.status,
      total,
      analyzed,
      pct,
      call_count:    batch.call_count,
      skipped_count: batch.skipped_count,
    },
  });
}));

/**
 * POST /api/projects/:projectId/batches/:batchId/aggregate
 * Recompute KPIs + charts for a specific batch.
 */
router.post('/:projectId/batches/:batchId/aggregate', asyncHandler(async (req, res) => {
  const { projectId, batchId } = req.params;

  const project = await fetchProject(projectId);
  if (!project) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  const result = await aggregateAgent(
    project.project_key,
    project.tenant_config_key,
    { batchId: parseInt(batchId), projectId: parseInt(projectId) }
  );

  res.json({ success: true, data: result });
}));

// ═══════════════════════════════════════════════════════════════
// DATA QUERIES
// ═══════════════════════════════════════════════════════════════

/**
 * GET /api/projects/:projectId/calls
 * Paginated call list. Filter by batch with ?batch=:batchId
 */
router.get('/:projectId/calls', asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const page      = parseInt(req.query.page  || '1',  10);
  const limit     = parseInt(req.query.limit || '15', 10);
  const batchId   = req.query.batch     ? parseInt(req.query.batch) : null;
  const direction = req.query.direction || null;

  const project = await fetchProject(projectId);
  if (!project) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  const result = await getCalls(
    project.project_key,
    project.tenant_config_key,
    { page, limit, direction, projectId: parseInt(projectId), batchId }
  );

  res.json({ success: true, data: result });
}));

/**
 * GET /api/projects/:projectId/analytics
 * Pre-computed KPIs. ?batch=:batchId for per-batch, omit for all-batches combined.
 */
router.get('/:projectId/analytics', asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const batchId = req.query.batch ? parseInt(req.query.batch) : null;

  const project = await fetchProject(projectId);
  if (!project) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }

  let query = supabase
    .from('project_analytics')
    .select('*')
    .eq('project_key', project.project_key)
    .eq('tenant_id', project.tenant_config_key);

  query = batchId
    ? query.eq('batch_id', batchId)
    : query.is('batch_id', null);

  const { data, error } = await query.single();
  if (error || !data) {
    return res.json({
      success: true,
      data:    null,
      message: 'No analytics yet. Run POST .../aggregate first.',
    });
  }

  res.json({ success: true, data });
}));

module.exports = router;
