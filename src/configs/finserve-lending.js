// src/configs/finserve-lending.js
// ─────────────────────────────────────────────────────────────
//  Tenant configuration for FinServe Lending (BFSI client)
//  Adding a new client = create a new file here, register in tenantConfig.js
// ─────────────────────────────────────────────────────────────

module.exports = {
  // ── Identity ──────────────────────────────────────────────
  tenant_id:    'finserve-lending',
  company_name: 'FinServe Lending',
  sector:       'BFSI',
  agent_type:   'mixed',  // both inbound support + outbound sales

  // ── Agent mapping (slug → description for UI) ─────────────
  agent_map: {
    'inbound-support': { label: 'Customer Support Agent', direction: 'inbound' },
    'lead-gen':        { label: 'Lead Generation Agent',  direction: 'outbound' },
    'csat':            { label: 'CSAT Survey Agent',      direction: 'outbound' },
  },

  // ── Language & Region ─────────────────────────────────────
  primary_languages: ['hi', 'ta', 'te', 'en'],
  timezone:          'Asia/Kolkata',
  currency:          'INR',
  currency_symbol:   '₹',

  // ── Business context (GOES INTO LLM PROMPT) ───────────────
  business_context: {
    products: [
      'personal loans',
      'EMI-based products',
      'home loans',
    ],

    // Inbound intents (used in inbound prompt)
    common_intents: [
      { key: 'emi_query',       label: 'EMI Query',       description: 'Questions about EMI amount, due date, auto-debit schedule' },
      { key: 'payment_failure', label: 'Payment Failure',  description: 'Payment not processed, amount not reflecting in account' },
      { key: 'loan_status',     label: 'Loan Status',      description: 'Application status, disbursement timeline queries' },
      { key: 'foreclosure',     label: 'Foreclosure',      description: 'Pre-closure amount, process and documentation queries' },
      { key: 'kyc_documents',   label: 'KYC Documents',    description: 'Pending documents, submission process, verification status' },
      { key: 'complaint',       label: 'Complaint',        description: 'Formal complaint or escalation request' },
      { key: 'general_inquiry', label: 'General Inquiry',  description: 'Everything else not covered above' },
      { key: 'unknown',         label: 'Unknown',          description: 'Cannot determine intent from available data' },
    ],

    // Outbound intents (used in outbound prompt)
    outbound_intents: [
      { key: 'lead_followup',     label: 'Lead Follow-up',     description: 'Following up on a web lead or enquiry' },
      { key: 'loan_offer',        label: 'Loan Offer',         description: 'Proactive loan offer or pre-approved communication' },
      { key: 'payment_reminder',  label: 'Payment Reminder',   description: 'EMI due date or overdue reminder' },
      { key: 'document_collection', label: 'Document Collection', description: 'Requesting pending KYC or loan documents' },
      { key: 'verification_call', label: 'Verification Call',  description: 'Identity or address verification call' },
      { key: 'survey',            label: 'Survey / CSAT',      description: 'Customer satisfaction or feedback call' },
      { key: 'unknown',           label: 'Unknown',            description: 'Cannot determine from available data' },
    ],

    escalation_signals: [
      'already called',
      'second time',
      'third time',
      'still not resolved',
      'speak to manager',
      'your manager',
      'file complaint',
      'consumer forum',
      'RBI',
      'legal action',
    ],
    positive_signals: ['thank you', 'resolved', 'understood', 'that helps', 'great'],
    regulatory_body:  'RBI',
    compliance_note:  'BFSI regulatory environment — any mention of RBI complaints is high risk and must set escalation_risk > 0.9',
  },

  // ── KPI benchmarks (shown as "industry avg" in UI) ────────
  kpi_benchmarks: {
    fcr_rate_target:           0.72,
    avg_handle_time_target:    222,    // 3m 42s in seconds
    escalation_rate_target:    0.10,
    repeat_contact_threshold:  7,      // days — same customer within 7 days = repeat
    conversion_rate_target:    0.25,   // outbound: 25% interested
  },

  // ── UI display config ─────────────────────────────────────
  dashboard_label:    'Customer Support Agent',
  north_star_metric:  'fcr_rate',
  sector_badge:       'BFSI · FinServe Lending',
};
