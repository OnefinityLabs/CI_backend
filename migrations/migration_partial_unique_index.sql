-- Fix: updateAnalysisProgress upsert needs a unique constraint on (project_key, tenant_id)
-- for the global row (batch_id IS NULL). Without this, every chunk update during processing
-- INSERTs a duplicate row instead of updating the existing one.
--
-- This partial unique index only enforces uniqueness on global (batch_id IS NULL) rows.
-- Batch-specific rows (batch_id = 1, 2, 3...) coexist freely.

-- First, clean up any existing duplicate global rows (keep the newest one)
DELETE FROM project_analytics a
USING project_analytics b
WHERE a.project_key = b.project_key
  AND a.tenant_id = b.tenant_id
  AND a.batch_id IS NULL
  AND b.batch_id IS NULL
  AND a.computed_at < b.computed_at;

-- Now create the partial unique index
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_analytics_global
ON project_analytics(project_key, tenant_id)
WHERE batch_id IS NULL;
