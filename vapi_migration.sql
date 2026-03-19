-- ═══════════════════════════════════════════════════════════════
--  VAPI PLATFORM INTEGRATION — Database Migration
--  Run this in the Supabase SQL Editor
-- ═══════════════════════════════════════════════════════════════

-- 1. Add platform column to agents table
ALTER TABLE agents ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'elevenlabs';

-- 2. Add platform + Vapi-specific columns to conversations table
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'elevenlabs';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS end_reason text;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS success_evaluation boolean;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS recording_url text;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS stereo_recording_url text;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS cost_breakdown jsonb;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS performance_metrics jsonb;

-- 3. Create index for platform-based queries
CREATE INDEX IF NOT EXISTS idx_conversations_platform ON conversations (platform);
CREATE INDEX IF NOT EXISTS idx_agents_platform ON agents (platform);

-- Done! Now agents and conversations both have a 'platform' column
-- that defaults to 'elevenlabs' (backward compatible).
