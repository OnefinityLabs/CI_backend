// src/prompts/promptBuilder.js
// ─────────────────────────────────────────────────────────────
//  Direction-aware prompt generation for LLM analysis.
//  Inbound = support/service analysis
//  Outbound = sales/outreach analysis
//  Both share sentiment, emotion, performance, summary, flags
// ─────────────────────────────────────────────────────────────

/**
 * Build the correct prompt based on call direction.
 * @param {object} call - normalized call row from DB
 * @param {string|null} transcriptEnglish - English translation of the call
 * @param {object} tenantConfig - tenant configuration object
 * @returns {string} The prompt string for GPT
 */
function buildAnalysisPrompt(call, transcriptEnglish, tenantConfig) {
  if (call.direction === 'outbound') {
    return buildOutboundPrompt(call, transcriptEnglish, tenantConfig);
  }
  return buildInboundPrompt(call, transcriptEnglish, tenantConfig);
}

// ═══════════════════════════════════════════════════════════════
// INBOUND SUPPORT PROMPT
// ═══════════════════════════════════════════════════════════════

function buildInboundPrompt(call, transcript, config) {
  const ctx = config.business_context;
  const intentList = ctx.common_intents.map(i => `"${i.key}"`).join(' | ');
  const intentDescriptions = ctx.common_intents
    .map(i => `  - ${i.key}: ${i.description}`)
    .join('\n');
  const escalationSignals = ctx.escalation_signals.map(s => `"${s}"`).join(', ');
  const hasTranscript = transcript && transcript.trim().length > 20;

  return `You are a senior conversation intelligence analyst for ${config.company_name}, a ${config.sector} company in India.

CALL TYPE: INBOUND SUPPORT CALL
CALL METADATA:
- Call ID: ${call.cx_call_id}
- Duration: ${call.duration_seconds}s
- Direction: inbound
- Status: ${call.status}
- Agent: ${call.agent_name || 'Unknown'}
- Repeat caller (within ${config.kpi_benchmarks.repeat_contact_threshold} days): ${call.is_repeat_contact ? 'YES — customer called before recently' : 'No'}
- Hangup: ${call.hangup_reason || 'N/A'}
- Time: ${call.started_at || 'Unknown'}

${hasTranscript ? `TRANSCRIPT (English translation):
"""
${transcript}
"""` : `NOTE: No transcript available. Infer analysis from call metadata only.
- Short calls (<30s) are likely quick questions or misdials
- Long calls (>120s) suggest complex issues or escalations
- Repeat callers have higher frustration probability`}

COMPANY CONTEXT:
${config.company_name} offers: ${ctx.products.join(', ')}.

Customer intents for classification:
${intentDescriptions}

HIGH ESCALATION RISK signals — set escalation_risk > 0.7 if detected: ${escalationSignals}
${ctx.compliance_note ? `\nCompliance: ${ctx.compliance_note}` : ''}

RULES:
- sentiment_score: -1.0 = very frustrated/angry, 0.0 = neutral, +1.0 = very satisfied
- escalation_risk: 0.0–1.0 probability; MUST be > 0.7 if escalation signals detected
- fcr_eligible: true ONLY if the call was completed AND issue appears fully resolved
- key_topic: exactly one sentence, max 15 words, factual
- primary_intent: pick the configured intent that best matches. If NO configured intent matches, write a SHORT descriptive label (e.g. "product_inquiry", "upvc_windows_query"). NEVER return "unknown" if the transcript reveals a clear intent.
- call_outcome: "resolved" if the customer's question was answered, "pending" if follow-up is needed, "escalated" if transferred/complained
- improvement_suggestions: 1-3 actionable suggestions for the agent or process. Be specific. Examples: "Agent should confirm next steps before ending call", "Provide product catalog link via SMS"
- If no transcript and call was short: sentiment_label = "neutral", call_outcome based on metadata

Return ONLY valid JSON. No explanation. No markdown. No code blocks.

{
  "sentiment_label":     "positive" | "neutral" | "negative",
  "sentiment_score":     <float -1.0 to 1.0>,
  "call_outcome":        "resolved" | "escalated" | "pending" | "no_answer" | "failed",
  "primary_intent":      ${intentList} | "<inferred_intent_if_none_match>",
  "key_topic":           "<one sentence, max 15 words>",
  "escalation_risk":     <float 0.0 to 1.0>,
  "fcr_eligible":        <true if fully resolved on first contact, else false>,
  "customer_emotion":    "calm" | "frustrated" | "angry" | "confused" | "satisfied",
  "agent_performance":   "good" | "average" | "poor",
  "repeat_contact_risk": <true if customer likely to call again, else false>,
  "summary":             "<2-3 sentence summary>",
  "flags":               ["array of high-risk phrases detected, empty if none"],
  "failure_reasons":     [{"category": "<reason>", "confidence": <0-1>, "explanation": "<why>"}],
  "improvement_suggestions": ["actionable suggestion 1", "suggestion 2"]
}`;
}

// ═══════════════════════════════════════════════════════════════
// OUTBOUND SALES / OUTREACH PROMPT
// ═══════════════════════════════════════════════════════════════

function buildOutboundPrompt(call, transcript, config) {
  const ctx = config.business_context;
  const outboundIntents = (ctx.outbound_intents || [])
    .map(i => `  - ${i.key}: ${i.description}`)
    .join('\n');
  const hasTranscript = transcript && transcript.trim().length > 20;

  return `You are a senior conversation intelligence analyst for ${config.company_name}, a ${config.sector} company in India.

CALL TYPE: OUTBOUND SALES / OUTREACH CALL
CALL METADATA:
- Call ID: ${call.cx_call_id}
- Duration: ${call.duration_seconds}s
- Direction: outbound
- Status: ${call.status}
- Campaign: ${call.campaign_name || 'Unknown'}
- Agent: ${call.agent_name || 'Unknown'}
- Hangup: ${call.hangup_reason || 'N/A'}
- Time: ${call.started_at || 'Unknown'}

${hasTranscript ? `TRANSCRIPT (English translation):
"""
${transcript}
"""` : `NOTE: No transcript available. Infer analysis from call metadata only.
- Very short calls (<15s) are likely no-answer or immediate hangups
- Medium calls (30-120s) suggest the customer listened to the pitch
- Long calls (>120s) suggest genuine interest or complex discussion`}

COMPANY CONTEXT:
${config.company_name} offers: ${ctx.products.join(', ')}.

Outbound call reasons:
${outboundIntents || '  - General outreach'}

RULES:
- outreach_outcome: categorize the result of this sales/outreach call
- lead_quality: rate the customer's potential based on their engagement
- callback_requested: true if the customer asked to be called back later
- If outreach_outcome is "do_not_call": customer explicitly asked to stop calling — ALWAYS flag
- key_topic: exactly one sentence, max 15 words, factual
- agent_performance: evaluate based on pitch quality, objection handling, professionalism
- improvement_suggestions: 1-3 actionable suggestions for the agent. Be specific.

Return ONLY valid JSON. No explanation. No markdown. No code blocks.

{
  "sentiment_label":     "positive" | "neutral" | "negative",
  "sentiment_score":     <float -1.0 to 1.0>,
  "outreach_outcome":    "interested" | "not_interested" | "callback_scheduled" | "no_answer" | "wrong_number" | "do_not_call",
  "outreach_reason":     "<why was this call made — inferred from context>",
  "lead_quality":        "hot" | "warm" | "cold" | "invalid",
  "key_topic":           "<one sentence, max 15 words>",
  "escalation_risk":     <float 0.0 to 1.0>,
  "customer_emotion":    "calm" | "frustrated" | "angry" | "confused" | "interested" | "not_interested",
  "agent_performance":   "good" | "average" | "poor",
  "callback_requested":  <true | false>,
  "summary":             "<2-3 sentence summary>",
  "flags":               ["do_not_call if customer asked to stop, else empty"],
  "improvement_suggestions": ["actionable suggestion 1", "suggestion 2"]
}`;
}

module.exports = { buildAnalysisPrompt };
