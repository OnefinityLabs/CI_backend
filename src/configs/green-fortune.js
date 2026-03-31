// src/configs/green-fortune.js
// ─────────────────────────────────────────────────────────────
//  Tenant configuration for GreenFortune
//  India's fastest growing uPVC windows & doors brand
//  Sector: Building Materials / Home Improvement
//  Model: B2B (fabricators) + B2C (homeowners, builders)
//  Website: thegreenfortune.com | Phone: 9959 083 498
// ─────────────────────────────────────────────────────────────

module.exports = {
  // ── Identity ──────────────────────────────────────────────
  tenant_id:    'green-fortune',
  company_name: 'GreenFortune',
  sector:       'Building Materials',
  agent_type:   'mixed',  // inbound support + outbound lead follow-up

  // ── Agent mapping ─────────────────────────────────────────
  agent_map: {
    'inbound-support': { label: 'Customer Support Agent',  direction: 'inbound' },
    'lead-gen':        { label: 'Lead Generation Agent',   direction: 'outbound' },
    'fabricator-desk': { label: 'Fabricator Partner Desk', direction: 'mixed' },
    'post-sales':      { label: 'Post-Sales & AMC Agent',  direction: 'outbound' },
  },

  // ── Language & Region ─────────────────────────────────────
  // Customers are pan-India — Hindi, Telugu, Tamil, Kannada, Malayalam are common
  primary_languages: ['hi', 'te', 'ta', 'kn', 'ml', 'en'],
  timezone:          'Asia/Kolkata',
  currency:          'INR',
  currency_symbol:   '₹',

  // ── Business context (GOES INTO LLM PROMPT) ───────────────
  business_context: {

    products: [
      'uPVC windows (sliding, casement, double-hung, fixed)',
      'uPVC doors (French doors, folding doors, sliding doors)',
      'uPVC profiles and materials (50/60/80/88/90/99/112 series)',
      'IndiFrame — finished/readymade windows and doors brand',
      'hardware accessories (handles, rollers, locks, mesh, grills)',
      'glass options (clear, frosted, laminated, tinted, single/double/triple glazing)',
    ],

    // Who calls them — important context for the LLM
    customer_types: [
      'homeowners wanting to install or replace windows/doors',
      'fabricator partners ordering uPVC profiles and materials',
      'builders and contractors for residential/commercial projects',
      'architects requesting technical specs and samples',
      'resort/hotel owners for large-scale projects',
    ],

    // Inbound intents — what customers call in about
    common_intents: [
      { key: 'pricing_inquiry',    label: 'Pricing Inquiry',      description: 'Asking for price per sq.ft, price per kg for profiles, quotation for a specific window/door size or type. Starting price is ₹350/sq.ft.' },
      { key: 'product_inquiry',    label: 'Product Inquiry',      description: 'Questions about product types, profiles series, dimensions, colour options (milk white, walnut, black, wood-textured), glass types, customisation' },
      { key: 'quotation_request',  label: 'Quotation Request',    description: 'Customer wants a formal quote for a project — provide sq.ft requirement, window count, location' },
      { key: 'order_status',       label: 'Order Status',         description: 'Tracking an existing order, delivery timeline, dispatch status. Delivery starts within 15 days from order.' },
      { key: 'installation_query', label: 'Installation Query',   description: 'Questions about installation process, scheduling, who installs, charges. GreenFortune has in-house installation team.' },
      { key: 'after_sales_service',label: 'After-Sales / AMC',    description: 'Service request post-installation, AMC (Annual Maintenance Contract), repair of hardware, handles, rollers. 10-year warranty on products.' },
      { key: 'warranty_claim',     label: 'Warranty Claim',       description: 'Reporting defect, damage, discoloration, warping, or hardware failure within warranty period' },
      { key: 'fabricator_support', label: 'Fabricator Support',   description: 'B2B partner needing technical help, PartnerGate app support, profile optimization, design queries, material replenishment' },
      { key: 'complaint',          label: 'Complaint',            description: 'Formal complaint about wrong product delivered, installation quality, delayed delivery, unresolved issue' },
      { key: 'general_inquiry',    label: 'General Inquiry',      description: 'Everything else — dealer location, store finder, brochure request, comparing with aluminium/wooden alternatives' },
      { key: 'unknown',            label: 'Unknown',              description: 'Cannot determine intent from available data' },
    ],

    // Outbound intents — what agents call customers about
    outbound_intents: [
      { key: 'lead_followup',          label: 'Web Lead Follow-up',      description: 'Following up on a web enquiry or Fair Price Estimator submission on thegreenfortune.com' },
      { key: 'quotation_followup',     label: 'Quotation Follow-up',     description: 'Following up on a sent quotation to check interest and close the deal' },
      { key: 'order_confirmation',     label: 'Order Confirmation',      description: 'Confirming order details, specifications, delivery address before dispatch' },
      { key: 'delivery_coordination',  label: 'Delivery Coordination',   description: 'Coordinating delivery date/time, site readiness check before dispatching material' },
      { key: 'installation_scheduling',label: 'Installation Scheduling', description: 'Booking or confirming the installation appointment with the customer' },
      { key: 'payment_reminder',       label: 'Payment Reminder',        description: 'Reminding customer of pending payment for order or balance after installation' },
      { key: 'post_install_survey',    label: 'Post-Install Survey',     description: 'CSAT/feedback call after installation is complete — satisfaction, product quality, agent behaviour' },
      { key: 'fabricator_outreach',    label: 'Fabricator Outreach',     description: 'B2B call to fabricator partner — new product launch, design update, profile stock replenishment' },
      { key: 'unknown',                label: 'Unknown',                 description: 'Cannot determine outreach reason from available data' },
    ],

    // These phrases in a call = high escalation risk
    escalation_signals: [
      'wrong product',
      'wrong size',
      'damaged',
      'broken',
      'not installed properly',
      'leaking',
      'gap in frame',
      'still waiting',
      'not delivered yet',
      'already paid',
      'want refund',
      'cancel order',
      'consumer forum',
      'legal action',
      'social media',
      'complaint',
      'very disappointed',
      'wasted money',
    ],

    positive_signals: [
      'thank you',
      'happy with',
      'satisfied',
      'good quality',
      'fast delivery',
      'great installation',
      'will recommend',
      'place another order',
    ],

    // Key product knowledge the LLM should know when analyzing calls
    product_knowledge: [
      'Price starts at ₹350 per sq.ft. Profile price is quoted per kg.',
      'Delivery within 15 days from order confirmation.',
      '10-year warranty on all products. 15-year warranty on profiles.',
      'Products available in 100+ cities across India.',
      '150+ fabricator partners in the B2B network.',
      'PartnerGate is GreenFortune\'s proprietary app for fabricator partners.',
      'IndiFrame is GreenFortune\'s finished/readymade window and door brand.',
      'In-house installation team — trained personnel supervised by quality manager.',
      'Products certified to EN ISO and ASTM international standards, tested at CIPET.',
      'Profile series available: 50, 60, 80, 88, 90, 99, 112mm.',
      'Glass options: clear, frosted, laminated, tinted. Single/double/triple glazing.',
      'Colours: milk white, black, walnut, grey, wood-textured laminates.',
      'B2C pricing via Fair Price Estimator at thegreenfortune.com.',
      '1-year free service after installation for builder/contractor projects.',
      '24-hour SLA for service requests on builder projects.',
    ],

    regulatory_body:  null,  // No specific regulatory body like RBI for BFSI
    compliance_note:  'Building materials sector — if customer mentions BIS standards, CIPET certification, or EN ISO compliance queries, these are technical/quality concerns, treat as product_inquiry with escalation_risk 0.3.',
  },

  // ── KPI benchmarks ────────────────────────────────────────
  kpi_benchmarks: {
    fcr_rate_target:           0.75,   // 75% — target for support resolution on first call
    avg_handle_time_target:    180,    // 3 minutes — typical for pricing/product query
    escalation_rate_target:    0.08,   // 8% — complaints and warranty claims
    repeat_contact_threshold:  14,     // days — construction projects = customers call back within 2 weeks
    conversion_rate_target:    0.30,   // outbound: 30% of web leads convert to quotation
    callback_rate_target:      0.20,   // 20% of outbound calls result in callback scheduled
  },

  // ── UI display config ─────────────────────────────────────
  dashboard_label:    'Customer Support Agent',
  north_star_metric:  'fcr_rate',
  sector_badge:       'Building Materials · GreenFortune',
};