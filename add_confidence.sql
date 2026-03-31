-- ═══════════════════════════════════════════════════════════════
-- Add analysis_confidence to poc_call_analysis
-- Run in Supabase SQL Editor
-- ═══════════════════════════════════════════════════════════════

-- 1. Add the column (safe — does nothing if already exists)
ALTER TABLE poc_call_analysis
ADD COLUMN IF NOT EXISTS analysis_confidence float;

-- 2. Recreate the view to expose the new column
DROP VIEW IF EXISTS poc_calls_view;

CREATE VIEW poc_calls_view AS
SELECT 
  r.*,
  a.id                    AS analysis_id,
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
FROM poc_call_records r
LEFT JOIN poc_call_analysis a ON r.id = a.call_record_id;

-- 3. Verify
SELECT 'analysis_confidence column added' AS status;
