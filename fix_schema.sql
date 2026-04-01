-- ═══════════════════════════════════════════════════════════════
-- Schema Fix: Add is_repeat_contact to poc_call_records
-- Must DROP view first since r.* column order changes
-- ═══════════════════════════════════════════════════════════════

-- Step 1: Drop existing view (it depends on r.*)
DROP VIEW IF EXISTS poc_calls_view;

-- Step 2: Add column to call_records
ALTER TABLE poc_call_records 
ADD COLUMN IF NOT EXISTS is_repeat_contact boolean DEFAULT false;

-- Step 3: Migrate existing repeat flags from analysis table
UPDATE poc_call_records r
SET is_repeat_contact = a.is_repeat_contact
FROM poc_call_analysis a
WHERE r.id = a.call_record_id 
AND a.is_repeat_contact IS NOT NULL;

-- Step 4: Recreate the view
CREATE VIEW poc_calls_view AS
SELECT 
  r.*,
  a.id AS analysis_id,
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
  a.analysis_version,
  a.analyzed_at
FROM poc_call_records r
LEFT JOIN poc_call_analysis a ON r.id = a.call_record_id;

-- Verify
SELECT 'poc_call_records' AS tbl, COUNT(*) AS cnt FROM poc_call_records
UNION ALL
SELECT 'poc_call_analysis', COUNT(*) FROM poc_call_analysis;
