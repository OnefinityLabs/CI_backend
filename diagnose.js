// diagnose.js — Deep audit of what's in the DB vs what should be there
// Run: node diagnose.js

require('dotenv').config();
const supabase = require('./src/utils/supabase');
const fs = require('fs');
const { parse } = require('csv-parse/sync');

async function diagnose() {
  console.log('\n═══════════════════════════════════════════════════');
  console.log('  ConvIQ POC — DATABASE DIAGNOSTIC REPORT');
  console.log('═══════════════════════════════════════════════════\n');

  // ── 1. Overall Stats ───────────────────────────────────────
  console.log('📊 SECTION 1: ROW COUNTS BY STATUS');
  console.log('─'.repeat(50));

  const { count: totalRows } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true });

  const { count: pendingRows } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('transcription_status', 'pending');

  const { count: doneRows } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('transcription_status', 'done');

  const { count: skippedNotAnswered } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('transcription_status', 'skipped_not_answered');

  const { count: tooShort } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('transcription_status', 'too_short');

  const { count: noAudio } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('transcription_status', 'no_audio');

  const { count: analyzedRows } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .not('analyzed_at', 'is', null);

  console.log(`  Total rows in DB:           ${totalRows}`);
  console.log(`  ┣ Pending (need processing): ${pendingRows}`);
  console.log(`  ┣ Done (transcribed+analyzed):${doneRows}`);
  console.log(`  ┣ Skipped (not answered):     ${skippedNotAnswered}`);
  console.log(`  ┣ Too short (<5s):            ${tooShort}`);
  console.log(`  ┗ No audio:                   ${noAudio}`);
  console.log(`  Fully analyzed (has LLM data):${analyzedRows}`);
  console.log('');

  // ── 2. The 5 Analyzed Calls — FULL DATA ────────────────────
  console.log('🔬 SECTION 2: THE 5 FULLY ANALYZED CALLS');
  console.log('─'.repeat(50));

  const { data: analyzed } = await supabase
    .from('poc_calls')
    .select('*')
    .not('analyzed_at', 'is', null)
    .order('analyzed_at', { ascending: true });

  if (!analyzed || analyzed.length === 0) {
    console.log('  ⚠️  No analyzed calls found!');
  } else {
    for (let i = 0; i < analyzed.length; i++) {
      const c = analyzed[i];
      console.log(`\n  ━━━ Call ${i + 1}/${analyzed.length} ━━━`);
      console.log(`  Call ID:        ${c.cx_call_id}`);
      console.log(`  Direction:      ${c.direction}`);
      console.log(`  Status:         ${c.status}`);
      console.log(`  Duration:       ${c.duration_seconds}s`);
      console.log(`  Agent:          ${c.agent_name || 'NULL'}`);
      console.log(`  Customer:       ${c.customer_number}`);
      console.log(`  Customer Name:  ${c.customer_name || 'NULL'}`);
      console.log(`  Campaign:       ${c.campaign_name || 'NULL'}`);
      console.log(`  Started At:     ${c.started_at}`);
      console.log(`  Recording URL:  ${c.recording_url ? c.recording_url.slice(0, 60) + '...' : 'NULL'}`);
      console.log(`  Circle:         ${c.circle || 'NULL'}`);
      console.log(`  Operator:       ${c.operator || 'NULL'}`);
      console.log(`  Hangup:         ${c.hangup_reason || 'NULL'}`);
      console.log(`  Hold Duration:  ${c.hold_duration_secs}s`);
      console.log(`  Wrap-up:        ${c.wrap_up_secs}s`);
      console.log('');
      console.log(`  ── Transcription ──`);
      console.log(`  Status:          ${c.transcription_status}`);
      console.log(`  Language:        ${c.transcript_language || 'NULL'}`);
      console.log(`  Hallucinated:    ${c.transcript_hallucinated}`);
      console.log(`  Original (first 150):  ${(c.transcript_original || 'NULL').slice(0, 150)}`);
      console.log(`  English (first 150):   ${(c.transcript_english || 'NULL').slice(0, 150)}`);
      console.log('');
      console.log(`  ── LLM Analysis ──`);
      console.log(`  Sentiment:       ${c.sentiment_label} (${c.sentiment_score})`);
      console.log(`  Key Topic:       ${c.key_topic || 'NULL'}`);
      console.log(`  Escalation Risk: ${c.escalation_risk}`);
      console.log(`  Customer Emotion:${c.customer_emotion || 'NULL'}`);
      console.log(`  Agent Perf:      ${c.agent_performance || 'NULL'}`);
      console.log(`  Summary:         ${(c.analysis_summary || 'NULL').slice(0, 200)}`);
      console.log(`  Flags:           ${JSON.stringify(c.analysis_flags)}`);

      if (c.direction === 'inbound') {
        console.log(`  Call Outcome:    ${c.call_outcome || 'NULL'}`);
        console.log(`  Primary Intent:  ${c.primary_intent || 'NULL'}`);
        console.log(`  FCR Eligible:    ${c.fcr_eligible}`);
        console.log(`  Repeat Contact:  ${c.is_repeat_contact}`);
        console.log(`  Repeat Risk:     ${c.repeat_contact_risk}`);
        console.log(`  Failure Reasons: ${JSON.stringify(c.failure_reasons)}`);
      } else {
        console.log(`  Outreach Outcome:${c.outreach_outcome || 'NULL'}`);
        console.log(`  Outreach Reason: ${c.outreach_reason || 'NULL'}`);
        console.log(`  Lead Quality:    ${c.lead_quality || 'NULL'}`);
        console.log(`  Callback:        ${c.callback_requested}`);
      }
      console.log(`  Analyzed At:     ${c.analyzed_at}`);
    }
  }

  // ── 3. Compare 10 random DB rows with CSV ──────────────────
  console.log('\n\n📋 SECTION 3: DB vs CSV — FIELD-BY-FIELD COMPARISON (10 rows)');
  console.log('─'.repeat(50));

  // Load CSV
  const csvPath = 'c:\\Users\\HP\\Desktop\\oneFinity\\dummy_data\\sample_calls_large.csv';
  if (!fs.existsSync(csvPath)) {
    console.log('  ⚠️  CSV file not found at', csvPath);
  } else {
    const fileContent = fs.readFileSync(csvPath, 'utf-8');
    const csvRows = parse(fileContent, { columns: true, skip_empty_lines: true, trim: true, relax_column_count: true });

    // Pick 10 random calls that are in the DB
    const sampleIds = [];
    const tried = new Set();
    while (sampleIds.length < 10 && tried.size < 50) {
      const idx = Math.floor(Math.random() * csvRows.length);
      if (tried.has(idx)) continue;
      tried.add(idx);

      const rawRow = csvRows[idx];
      let callId = rawRow['Call ID'] || '';
      callId = callId.replace(/"/g, '').trim();
      if (callId) sampleIds.push({ idx, callId, rawRow });
    }

    for (const { idx, callId, rawRow } of sampleIds) {
      const { data: dbRow } = await supabase
        .from('poc_calls')
        .select('*')
        .eq('cx_call_id', callId)
        .eq('tenant_id', 'finserve-lending')
        .single();

      if (!dbRow) {
        console.log(`\n  Row ${idx}: Call ID ${callId} — NOT FOUND in DB (was a duplicate)`);
        continue;
      }

      console.log(`\n  ━━━ CSV Row #${idx} | Call ID: ${callId} ━━━`);

      const checks = [
        ['Direction',       rawRow['Direction']?.toLowerCase(),           dbRow.direction],
        ['Status (CSV→DB)', rawRow['Call Status'],                        dbRow.status + ` (mapped from "${rawRow['Call Status']}")`],
        ['Customer #',      rawRow['Customer Number']?.trim(),            dbRow.customer_number],
        ['Customer Name',   rawRow['Customer Name']?.trim(),              dbRow.customer_name || 'null'],
        ['Agent Name',      rawRow['Answered By Agent']?.trim(),          dbRow.agent_name || 'null'],
        ['Duration (CSV)',  rawRow['Conversation Duration'],              `${dbRow.duration_seconds}s`],
        ['Recording URL',   rawRow['Recording']?.trim() ? '✅ exists' : '❌ empty', dbRow.recording_url ? '✅ exists' : '❌ null'],
        ['Campaign Name',   rawRow['Campaign Name']?.trim() || 'empty',  dbRow.campaign_name || 'null'],
        ['Circle',          rawRow['Circle']?.trim() || 'empty',         dbRow.circle || 'null'],
        ['Operator',        rawRow['Operator']?.trim() || 'empty',       dbRow.operator || 'null'],
        ['Hangup Cause',    rawRow['Hangup Cause']?.trim() || 'empty',   dbRow.hangup_reason || 'null'],
        ['Skip Reason',     '—',                                         dbRow.skip_reason || 'null (= queued for processing)'],
        ['Trans. Status',   '—',                                         dbRow.transcription_status],
      ];

      // Check N/A handling
      const naFields = ['SIP Response Code', 'Auto Attendant', 'Ivr', 'Department', 'Voicemail'];
      let naHandled = true;
      for (const f of naFields) {
        if (rawRow[f] === 'N/A') {
          // These fields aren't stored directly, but let's check clean() worked for fields that ARE stored
        }
      }

      for (const [field, csvVal, dbVal] of checks) {
        const csvDisplay = (csvVal === 'N/A' || csvVal === '' || csvVal === undefined) ? `"${csvVal || ''}"` : csvVal;
        const match = csvVal === dbVal || (csvVal === 'N/A' && dbVal === 'null') || (csvVal === '' && dbVal === 'null');
        const icon = match ? '✅' : '⚡';
        console.log(`    ${icon} ${field.padEnd(18)} CSV: ${String(csvDisplay).padEnd(30)} DB: ${dbVal}`);
      }
    }
  }

  // ── 4. N/A Handling Verification ───────────────────────────
  console.log('\n\n🧹 SECTION 4: N/A HANDLING CHECK');
  console.log('─'.repeat(50));

  const { count: naInCustomerName } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('customer_name', 'N/A');

  const { count: naInAgentName } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('agent_name', 'N/A');

  const { count: naInCircle } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('circle', 'N/A');

  const { count: naInOperator } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('operator', 'N/A');

  const { count: naInCampaign } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('campaign_name', 'N/A');

  const { count: naInHangup } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true })
    .eq('hangup_reason', 'N/A');

  console.log(`  Rows with literal "N/A" in customer_name: ${naInCustomerName} ${naInCustomerName === 0 ? '✅' : '❌ SHOULD BE 0'}`);
  console.log(`  Rows with literal "N/A" in agent_name:    ${naInAgentName} ${naInAgentName === 0 ? '✅' : '❌ SHOULD BE 0'}`);
  console.log(`  Rows with literal "N/A" in circle:        ${naInCircle} ${naInCircle === 0 ? '✅' : '❌ SHOULD BE 0'}`);
  console.log(`  Rows with literal "N/A" in operator:      ${naInOperator} ${naInOperator === 0 ? '✅' : '❌ SHOULD BE 0'}`);
  console.log(`  Rows with literal "N/A" in campaign_name: ${naInCampaign} ${naInCampaign === 0 ? '✅' : '❌ SHOULD BE 0'}`);
  console.log(`  Rows with literal "N/A" in hangup_reason: ${naInHangup} ${naInHangup === 0 ? '✅' : '❌ SHOULD BE 0'}`);

  // ── 5. Direction breakdown ─────────────────────────────────
  console.log('\n\n📊 SECTION 5: DIRECTION & STATUS BREAKDOWN');
  console.log('─'.repeat(50));

  const { count: inboundCount } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).eq('direction', 'inbound');
  const { count: outboundCount } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).eq('direction', 'outbound');
  const { count: completedCount } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).eq('status', 'completed');
  const { count: missedCount } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).eq('status', 'missed');
  const { count: hasRecording } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).not('recording_url', 'is', null);
  const { count: repeatCount } = await supabase
    .from('poc_calls').select('*', { count: 'exact', head: true }).eq('is_repeat_contact', true);

  console.log(`  Inbound:          ${inboundCount}  (${Math.round(inboundCount/totalRows*100)}%)`);
  console.log(`  Outbound:         ${outboundCount}  (${Math.round(outboundCount/totalRows*100)}%)`);
  console.log(`  Completed:        ${completedCount}`);
  console.log(`  Missed:           ${missedCount}`);
  console.log(`  Has Recording:    ${hasRecording}`);
  console.log(`  Repeat Contacts:  ${repeatCount}`);

  // ── 6. Summary ─────────────────────────────────────────────
  console.log('\n\n🏁 SUMMARY');
  console.log('─'.repeat(50));
  console.log(`  Total in DB:     ${totalRows}`);
  console.log(`  Fully analyzed:  ${analyzedRows} of ${pendingRows + (doneRows || 0)} quality calls`);
  console.log(`  Remaining:       ${pendingRows} calls still pending`);
  console.log(`  Skipped:         ${(skippedNotAnswered || 0) + (tooShort || 0) + (noAudio || 0)} (not processable)`);
  console.log('');
  console.log(`  WHY MOST FIELDS ARE NULL:`);
  console.log(`  ┣ ${skippedNotAnswered || 0} calls were MISSED → no recording → no transcript → no analysis`);
  console.log(`  ┣ ${tooShort || 0} calls were < 5 seconds → too short for meaningful analysis`);
  console.log(`  ┣ ${pendingRows} calls are PENDING → queued but not yet processed`);
  console.log(`  ┗ ${analyzedRows} calls are DONE → these have ALL fields populated`);
  console.log('');
  console.log(`  TO SEE ANALYZED DATA IN SUPABASE:`);
  console.log(`  Filter poc_calls where: transcription_status = "done"`);
  console.log(`  Or: analyzed_at IS NOT NULL`);
  console.log('');

  process.exit(0);
}

diagnose().catch(err => {
  console.error('Diagnostic failed:', err);
  process.exit(1);
});
