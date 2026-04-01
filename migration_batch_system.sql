-- ═══════════════════════════════════════════════════════════════
-- STEP 1 OF 6:  Batch System Migration
-- Run in Supabase SQL Editor
-- All new columns are NULLABLE — zero risk to existing data
-- ═══════════════════════════════════════════════════════════════

-- ── 1. project table — add name + description (boss left these out) ──────
ALTER TABLE project
  ADD COLUMN IF NOT EXISTS name        varchar,
  ADD COLUMN IF NOT EXISTS description varchar;

-- ── 2. cdr_batch — it exists but has no columns yet, add them all ────────
ALTER TABLE cdr_batch
  ADD COLUMN IF NOT EXISTS project_id        int8        REFERENCES project(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS label             varchar     NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS date_from         date,
  ADD COLUMN IF NOT EXISTS date_to           date,
  ADD COLUMN IF NOT EXISTS status            varchar     NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS call_count        int4        DEFAULT 0,
  ADD COLUMN IF NOT EXISTS queued_count      int4        DEFAULT 0,
  ADD COLUMN IF NOT EXISTS skipped_count     int4        DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source            varchar,
  ADD COLUMN IF NOT EXISTS original_filename varchar,
  ADD COLUMN IF NOT EXISTS created_at        timestamptz DEFAULT now();

-- ── 3. call_records — add the two critical FKs ───────────────────────────
ALTER TABLE call_records
  ADD COLUMN IF NOT EXISTS project_id int8 REFERENCES project(id),
  ADD COLUMN IF NOT EXISTS batch_id   int8 REFERENCES cdr_batch(id);

-- ── 4. agent_analytics — add batch_id for per-batch KPI rows ────────────
ALTER TABLE agent_analytics
  ADD COLUMN IF NOT EXISTS project_id int8 REFERENCES project(id),
  ADD COLUMN IF NOT EXISTS batch_id   int8 REFERENCES cdr_batch(id);

-- ── 5. Indexes on new FK columns (query performance) ────────────────────
CREATE INDEX IF NOT EXISTS idx_call_records_project    ON call_records(project_id);
CREATE INDEX IF NOT EXISTS idx_call_records_batch      ON call_records(batch_id);
CREATE INDEX IF NOT EXISTS idx_cdr_batch_project       ON cdr_batch(project_id);
CREATE INDEX IF NOT EXISTS idx_agent_analytics_project ON agent_analytics(project_id);
CREATE INDEX IF NOT EXISTS idx_agent_analytics_batch   ON agent_analytics(batch_id);

-- ── 6. Recreate calls_view to expose project_id and batch_id ────────────
DROP VIEW IF EXISTS calls_view;

CREATE VIEW calls_view AS
SELECT
  r.*,
  a.id                      AS analysis_id,
  a.transcript_original,
  a.transcript_english,
  a.transcript_language,
  a.transcript_confidence,
  a.transcript_hallucinated,
  a.transcript_labeled,
  a.sentiment_score,
  a.sentiment_label,
  a.key_topic,
  a.escalation_risk,
  a.customer_emotion,
  a.agent_performance,
  a.analysis_summary,
  a.analysis_flags,
  a.call_outcome,
  a.primary_intent,
  a.fcr_eligible,
  a.repeat_contact_risk,
  a.failure_reasons,
  a.improvement_suggestions,
  a.outreach_outcome,
  a.outreach_reason,
  a.lead_quality,
  a.callback_requested,
  a.analysis_confidence,
  a.analysis_version,
  a.analyzed_at
FROM call_records r
LEFT JOIN call_analysis a ON r.id = a.call_record_id;

-- ── 7. Verify — confirm all columns exist ────────────────────────────────
SELECT
  table_name,
  column_name,
  data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('project', 'cdr_batch', 'call_records', 'agent_analytics')
  AND column_name IN ('name','description','project_id','batch_id','label','status',
                      'call_count','date_from','date_to','source','original_filename')
ORDER BY table_name, column_name;
