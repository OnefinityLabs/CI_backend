-- ═══════════════════════════════════════════════════════════════
-- ConvIQ POC — Database Migration
-- Run this in Supabase SQL Editor
-- All tables have poc_ prefix — ZERO risk to existing data
-- Rollback = DROP TABLE poc_calls, poc_agent_analytics, poc_tenant_configs;
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS poc_calls (
  id                      uuid DEFAULT gen_random_uuid() PRIMARY KEY,

  -- ── Core call identification ────────────────────────────────
  cx_call_id              text NOT NULL,
  agent_key               text NOT NULL,
  tenant_id               text NOT NULL DEFAULT 'finserve-lending',

  -- ── Call metadata ───────────────────────────────────────────
  direction               text NOT NULL,
  status                  text NOT NULL,
  customer_number         text NOT NULL,
  customer_name           text,
  agent_number            text,
  agent_name              text,
  started_at              timestamptz,
  answered_at             timestamptz,
  ended_at                timestamptz,
  duration_seconds        integer DEFAULT 0,
  recording_url           text,
  recording_filename      text,

  -- ── Hangup & flow ──────────────────────────────────────────
  hangup_reason           text,
  agent_hangup            text,
  call_flow               jsonb,

  -- ── Campaign (new CSV) ─────────────────────────────────────
  campaign_id             text,
  campaign_name           text,

  -- ── Telecom metadata (new CSV) ─────────────────────────────
  circle                  text,
  operator                text,
  inbound_queue           text,

  -- ── Duration breakdown (new CSV, HH:MM:SS → seconds) ──────
  hold_duration_secs      integer DEFAULT 0,
  wrap_up_secs            integer DEFAULT 0,
  sla_adherence           text,

  -- ── Quality gate result ────────────────────────────────────
  skip_reason             text,

  -- ── Old CSV compatibility (nullable) ───────────────────────
  customer_checkin_id     integer,
  sub_order_id            integer,
  order_id                integer,
  customer_id             integer,
  agent_id                integer,
  smartflo_ref_id         text,
  smartflo_call_id        text,
  smartflo_uuid           text,
  hangup_reason_code      text,
  hangup_reason_key       text,

  -- ── Transcription (Whisper pipeline) ───────────────────────
  transcript_original     text,
  transcript_english      text,
  transcript_language     text,
  transcript_confidence   float,
  transcript_hallucinated boolean DEFAULT false,
  transcript_labeled      jsonb,
  transcription_status    text DEFAULT 'pending',
  transcription_error     text,
  transcribed_at          timestamptz,

  -- ── LLM analysis — SHARED (both directions) ───────────────
  sentiment_score         float,
  sentiment_label         text,
  key_topic               text,
  escalation_risk         float,
  customer_emotion        text,
  agent_performance       text,
  analysis_summary        text,
  analysis_flags          text[],

  -- ── LLM analysis — INBOUND-specific ────────────────────────
  call_outcome            text,
  primary_intent          text,
  fcr_eligible            boolean,
  is_repeat_contact       boolean,
  repeat_contact_risk     boolean,
  failure_reasons         jsonb,
  improvement_suggestions text[],

  -- ── LLM analysis — OUTBOUND-specific ───────────────────────
  outreach_outcome        text,
  outreach_reason         text,
  lead_quality            text,
  callback_requested      boolean,

  -- ── Analysis metadata ──────────────────────────────────────
  analysis_version        integer DEFAULT 0,
  analyzed_at             timestamptz,

  -- ── Timestamps ─────────────────────────────────────────────
  created_at              timestamptz DEFAULT now(),
  updated_at              timestamptz DEFAULT now(),

  UNIQUE(cx_call_id, tenant_id)
);

-- ── Aggregated KPIs per agent ────────────────────────────────
CREATE TABLE IF NOT EXISTS poc_agent_analytics (
  id                    uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  agent_key             text NOT NULL,
  tenant_id             text NOT NULL DEFAULT 'finserve-lending',
  computed_at           timestamptz DEFAULT now(),

  total_calls           integer,
  calls_answered        integer,
  calls_missed          integer,
  quality_calls         integer,
  fcr_rate              float,
  repeat_contact_rate   float,
  escalation_rate       float,
  avg_handle_time_secs  integer,
  avg_sentiment_score   float,

  conversion_rate       float,
  callback_rate         float,
  dnc_count             integer,

  fcr_by_query_type     jsonb,
  volume_by_query_type  jsonb,
  repeat_trend          jsonb,
  escalation_reasons    jsonb,
  outbound_outcomes     jsonb,

  total_analysed        integer,
  total_transcribed     integer,
  analysis_pct          float,

  UNIQUE(agent_key, tenant_id)
);

-- ── Tenant config storage ────────────────────────────────────
CREATE TABLE IF NOT EXISTS poc_tenant_configs (
  id              uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id       text NOT NULL UNIQUE,
  config          jsonb NOT NULL,
  created_at      timestamptz DEFAULT now(),
  updated_at      timestamptz DEFAULT now()
);

-- ── Performance indexes ──────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_poc_calls_agent_key    ON poc_calls(agent_key);
CREATE INDEX IF NOT EXISTS idx_poc_calls_tenant       ON poc_calls(tenant_id);
CREATE INDEX IF NOT EXISTS idx_poc_calls_status       ON poc_calls(status);
CREATE INDEX IF NOT EXISTS idx_poc_calls_direction    ON poc_calls(direction);
CREATE INDEX IF NOT EXISTS idx_poc_calls_customer     ON poc_calls(customer_number);
CREATE INDEX IF NOT EXISTS idx_poc_calls_transcript   ON poc_calls(transcription_status);
CREATE INDEX IF NOT EXISTS idx_poc_calls_analyzed     ON poc_calls(analyzed_at) WHERE analyzed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_poc_calls_skip         ON poc_calls(skip_reason) WHERE skip_reason IS NULL;
