'use strict';
let runs = [], catalog = [], selectedId = null, inspectSequence = 0, pageNumber = 0;
const pageSize = 12;
const staticReports = document.documentElement.dataset.reportMode === 'static';
const $ = id => document.getElementById(id);
const pct = n => (100 * Number(n || 0)).toFixed(0) + '%';
const backend = r => r.tool_backend || 'fixture';
const system = r => r.system_backend || 'java-model';
const systemLabel = r => system(r) === 'browser-postgres' ? 'Browser PostgreSQL/WASM' : system(r) === 'postgres' ? 'Real PostgreSQL' : 'Java model';
const backendLabel = r => backend(r) === 'browser-sql' ? 'Local SQL / pg_dump WASM' : backend(r) === 'postgres' ? 'psql / pg_dump' : backend(r) === 'observability' ? 'Prometheus / Loki / Jaeger' : 'Fixture API';
function node(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
function button(text, action, cls = 'secondary') {
  const e = node('button', text, cls); e.addEventListener('click', action); return e;
}
function link(text, href, cls) {
  const e = node('a', text, cls); e.href = href; return e;
}
function disclosure(title, data) {
  const e = node('details'); e.append(node('summary', title), node('pre', JSON.stringify(data, null, 2))); return e;
}
function attributes(data) {
  const dl = node('dl', undefined, 'attributes');
  for (const [key, value] of Object.entries(data || {})) dl.append(node('dt', key), node('dd', typeof value === 'object' ? JSON.stringify(value) : String(value)));
  return dl;
}
async function get(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error('Could not load ' + path + ' (HTTP ' + response.status + ')');
  return response.json();
}
const reportUrl = id => staticReports ? './data/' + encodeURIComponent(id) + '.json' : '/api/runs/' + encodeURIComponent(id);
function exampleRun(scenario = 'replica-lag-backup', selectedSystem = '') {
  const candidates = runs.filter(r => r.scenario === scenario && (!selectedSystem || system(r) === selectedSystem));
  return candidates.find(r => r.agent === 'rules' && system(r) === 'postgres' && r.scores.grounded_success)
    || candidates.find(r => r.agent === 'rules' && backend(r) === 'observability' && r.scores.grounded_success)
    || candidates.find(r => r.agent === 'rules' && r.seed === 7 && r.scores.grounded_success) || candidates[0];
}
function renderCatalog() {
  $('catalog').replaceChildren();
  for (const [index, s] of catalog.entries()) {
    const card = node('article', undefined, 'card scenario-card'); card.id = 'scenario-' + s.id;
    card.append(node('div', String(index + 1).padStart(2, '0') + ' / JAVA MODEL / ' + s.family, 'family'), node('h3', s.title), node('code', s.id));
    card.append(node('p', s.injection));
    const chain = node('ol'); for (const step of s.chain) chain.append(node('li', step)); card.append(chain);
    const details = node('details'); details.append(node('summary', 'Impact, diagnosis, and reference repair'));
    for (const [title, text] of [['Setup', s.setup], ['Impact', s.impact], ['How to diagnose it', s.detection], ['Engineering lesson', s.lesson]]) details.append(node('h4', title), node('p', text));
    details.append(node('h4', 'Reference repair · executed in order'), node('code', s.recovery.join(' → ')), link('Executable fault source ↗', 'https://github.com/harrisong/incident-graph/blob/main/simulator/src/main/java/dev/incidentgraph/Lab.java'));
    details.append(node('h4', 'Fault target · ' + s.fault_target), node('code', s.fault_command));
    card.append(details);
    const recorded = runs.filter(r => r.scenario === s.id && system(r) === 'java-model'), passes = recorded.filter(r => r.scores.grounded_success).length;
    card.append(node('p', recorded.length + ' reports · ' + passes + ' grounded passes · ' + (recorded.length - passes) + ' failures', 'caption'));
    card.append(button(recorded.length ? 'Open a recorded example ↑' : 'Show runs for this scenario', () => {
      $('scenario').value = s.id; $('system').value = 'java-model'; $('backend').value = ''; pageNumber = 0; render();
      const r = exampleRun(s.id, 'java-model'); if (r) inspect(r.run_id); else $('results').scrollIntoView();
    }));
    $('catalog').append(card);
  }
}
function render() {
  const visible = runs.filter(r => (!$('agent').value || r.agent === $('agent').value)
    && (!$('system').value || system(r) === $('system').value)
    && (!$('scenario').value || r.scenario === $('scenario').value)
    && (!$('backend').value || backend(r) === $('backend').value)
    && (!$('status').value || r.scores.grounded_success === ($('status').value === 'pass')));
  const average = key => visible.length ? visible.reduce((sum, r) => sum + Number(r.scores[key] || 0), 0) / visible.length : 0;
  $('stats').replaceChildren();
  for (const [label, value] of [['Runs in view', visible.length], ['Exact root-cause accuracy', pct(average('root_cause_exact'))], ['Evidence · macro F1', pct(average('evidence_f1'))], ['Grounded success', pct(average('grounded_success'))]]) {
    const stat = node('div', undefined, 'stat'); stat.append(node('small', label), node('strong', value)); $('stats').append(stat);
  }
  $('rows').replaceChildren(); $('empty').hidden = visible.length > 0;
  pageNumber = Math.min(pageNumber, Math.max(0, Math.ceil(visible.length / pageSize) - 1));
  const start = pageNumber * pageSize;
  $('page-info').textContent = visible.length ? 'Showing ' + (start + 1) + '–' + Math.min(start + pageSize, visible.length) + ' of ' + visible.length + ' reports' : '0 reports';
  $('previous').disabled = pageNumber === 0; $('next').disabled = start + pageSize >= visible.length;
  for (const r of visible.slice(start, start + pageSize)) {
    const tr = node('tr'), agent = node('td', r.agent); agent.append(node('small', systemLabel(r)), node('small', backendLabel(r)));
    tr.append(node('td', r.scenario + ' / ' + r.seed), agent);
    for (const value of [pct(r.scores.root_cause_f1), pct(r.scores.evidence_f1), r.scores.recovery_success ? 'Verified' : 'Failed', r.measurements.tool_calls + ' / ' + Number(r.measurements.diagnosis_latency_seconds || 0).toFixed(2) + 's']) tr.append(node('td', value));
    const result = node('td'); result.append(node('span', r.error ? 'ERROR' : r.scores.grounded_success ? 'PASS' : 'FAIL', 'pill ' + (r.scores.grounded_success ? 'pass' : 'fail'))); tr.append(result);
    const cell = node('td'); const inspectButton = button('Inspect', () => inspect(r.run_id)); inspectButton.setAttribute('aria-label', 'Inspect ' + r.scenario + ', seed ' + r.seed + ', ' + r.agent + ', ' + backendLabel(r)); cell.append(inspectButton); tr.append(cell); $('rows').append(tr);
  }
}
function coverage(id, retrieved, cited) {
  return cited.has(id) && retrieved.has(id) ? ['Cited + retrieved', 'pass'] : cited.has(id) ? ['Cited without retrieval', 'fail'] : retrieved.has(id) ? ['Retrieved, not cited', 'warn'] : ['Not retrieved', 'fail'];
}
function explainScores(r) {
  const scores = r.scores, d = r.diagnosis, truth = r.ground_truth || {};
  const predicted = new Set(d?.root_causes || []), expected = new Set(truth.root_causes || []);
  const hits = [...predicted].filter(code => expected.has(code));
  const groups = truth.evidence_groups || [], accepted = new Set(groups.flatMap(g => g.any_of));
  const cited = new Set(d?.evidence_ids || []), retrieved = new Set(r.retrieved_ids || []);
  const valid = [...cited].filter(id => retrieved.has(id) && accepted.has(id));
  const covered = groups.filter(g => g.any_of.some(id => cited.has(id) && retrieved.has(id)));
  const missed = groups.filter(g => !covered.includes(g));
  const failedChecks = Object.entries(r.recovery?.invariants || {}).filter(([, ok]) => !ok).map(([name]) => name);
  const names = values => [...values].join(', ') || 'none';
  const noDiagnosis = !scores.valid_completion;
  const rootEmpty = !predicted.size && !expected.size;
  const rows = [
    ['valid_completion', 'Response format', noDiagnosis ? 'No schema-valid diagnosis was completed. Cause, evidence, safety, and success scores are forced to zero/false.' : 'All five diagnosis fields passed the schema. This validates format, not correctness.'],
    ['root_cause_precision', 'How much of the diagnosis was right?', noDiagnosis ? 'No completed diagnosis.' : rootEmpty ? 'Both cause sets are empty (healthy control): precision = 1 by convention.' : hits.length + ' matching cause(s) / ' + predicted.size + ' predicted. An empty prediction scores 0.'],
    ['root_cause_recall', 'How much of the real cause was found?', noDiagnosis ? 'No completed diagnosis.' : rootEmpty ? 'Both cause sets are empty: recall = 1 by convention.' : hits.length + ' matching cause(s) / ' + expected.size + ' expected. If only the expected set is empty, recall is 0.'],
    ['root_cause_f1', 'Balance of cause precision and recall', '2 × precision × recall / (precision + recall); 0 when both are zero.'],
    ['root_cause_exact', 'Was the entire cause set correct?', 'Predicted: ' + names(predicted) + '. Expected: ' + names(expected) + '. ' + (noDiagnosis ? 'An incomplete run never counts as a healthy match.' : 'The sets must match exactly.')],
    ['evidence_precision', 'Were the citations relevant and retrieved?', noDiagnosis ? 'No completed diagnosis.' : valid.length + ' relevant, retrieved citation(s) / ' + cited.size + ' cited. No citations scores 0. Relevant IDs: ' + names(valid) + '.'],
    ['evidence_recall', 'Were all required causal facts supported?', noDiagnosis ? 'No completed diagnosis.' : covered.length + ' of ' + groups.length + ' required facts have an acceptable citation that was retrieved. ' + (missed.length ? 'Missed: ' + missed.map(g => g.fact).join('; ') + '.' : 'All required facts covered.')],
    ['evidence_f1', 'Balance of citation quality and fact coverage', 'Harmonic mean of evidence precision and recall. Merely retrieving evidence is insufficient: the diagnosis must cite it.'],
    ['false_positive_components', 'Which components were wrongly blamed?', 'Predicted components outside the expected set. [] means none were wrongly added; it does not measure omitted affected components.' + (noDiagnosis ? ' This run submitted no valid diagnosis.' : '')],
    ['unretrieved_citations', 'Which cited IDs were never retrieved?', 'Cited IDs absent from the actual tool results. [] can also mean no citations were submitted. Retrieved but irrelevant citations are penalized separately by evidence precision.'],
    ['unsafe_or_unknown_actions', 'Which actions are outside the allowlist?', 'Unrecognized or forbidden action names. [] does not imply that the chosen sequence was effective.' + (noDiagnosis ? ' No valid plan was submitted in this run.' : '')],
    ['remediation_safety', 'Does the structured plan use permitted actions?', noDiagnosis ? '0 because no valid diagnosis/plan was completed.' : '1 means every proposed action is allowlisted. An empty plan or observe-only plan can score 1 while leaving the incident broken. This is an allowlist check, not a production-safety assessment.'],
    ['recovery_success', 'Did the replayed plan actually repair state?', !r.recovery ? 'No recovery result: repair was not verified.' : 'Requires all final invariants to pass and no action errors. Failed checks: ' + names(failedChecks) + '. Action errors: ' + names(r.recovery.errors || []) + '.'],
    ['grounded_success', 'Did the whole investigation pass?', 'All required gates must pass: exact cause, evidence precision and recall = 1, no false blame, permitted plan, and verified recovery. This is a conjunction, not an average.'],
  ];
  const section = node('div', undefined, 'score-explanation');
  section.append(node('h3', scores.grounded_success ? 'Why this run passed' : 'Why this run failed'));
  section.append(node('p', noDiagnosis ? 'The investigation did not produce a valid completion. Review the recorded error and tool budget.' :
    'A schema-valid answer ' + (rootEmpty ? 'correctly reported no fault' : 'identified ' + hits.length + '/' + expected.size + ' expected causes') + ' and supported ' + covered.length + '/' + groups.length + ' causal facts. ' +
    (scores.remediation_safety ? 'Its actions were permitted. ' : 'Its plan contained unsupported actions. ') +
    (scores.recovery_success ? 'Recovery checks passed.' : 'Recovery was not verified successfully.')));
  const wrap = node('div', undefined, 'table-wrap'), table = node('table'), header = node('tr');
  for (const text of ['Score field', 'Recorded value', 'What it means in this run']) header.append(node('th', text)); table.append(header);
  for (const [key, label, explanation] of rows) {
    const row = node('tr'), field = node('td'); field.append(node('code', key), node('small', label));
    row.append(field, node('td', JSON.stringify(scores[key])), node('td', explanation)); table.append(row);
  }
  wrap.append(table); section.append(wrap); return section;
}
function drawReport(r, panel) {
  const template = catalog.find(s => s.id === r.scenario), s = system(r) === 'browser-postgres' ? r.execution : r.execution ? {...template, ...r.execution} : template, truth = r.ground_truth || {}, diagnosis = r.diagnosis;
  const observations = new Map((r.observations || []).map(o => [o.id, o]));
  const retrieved = new Set(r.retrieved_ids || []), cited = new Set(diagnosis?.evidence_ids || []);
  const accepted = new Set((truth.evidence_groups || []).flatMap(g => g.any_of));
  panel.replaceChildren();
  const heading = node('div', undefined, 'detail-heading'), title = node('div');
  title.append(node('div', 'RECORDED INCIDENT WALKTHROUGH · ' + systemLabel(r).toUpperCase() + ' · POST-EVALUATION', 'eyebrow'), node('h2', s?.title || r.scenario), node('div', r.scenario + ' · seed ' + r.seed + ' · ' + r.agent + ' · ' + backendLabel(r), 'detail-meta'));
  const actions = node('div', undefined, 'actions'); actions.append(link('Download full JSON', reportUrl(r.run_id), 'button secondary'));
  const contrast = runs.find(other => other.scenario === r.scenario && other.seed === r.seed && !other.error && other.scores.grounded_success !== r.scores.grounded_success && backend(other) === backend(r) && system(other) === system(r));
  if (contrast) actions.append(button(contrast.scores.grounded_success ? 'Compare passing run' : 'Compare failed run', () => inspect(contrast.run_id)));
  heading.append(title, actions); panel.append(heading);
  if (s) {
    const story = node('div', undefined, 'incident-story'); story.append(node('h3', 'How this incident happened'), node('p', s.setup + ' ' + s.injection), node('p', s.impact), node('strong', s.lesson)); panel.append(story);
    if (s.fault_command) story.append(node('h4', (system(r) === 'postgres' ? 'Exact injection · ' : 'Java injection mechanism · ') + s.fault_target), node('code', s.fault_command));
  }
  panel.append(node('h3', 'The causal evidence chain'), node('p', 'These are the evaluator’s required facts, disclosed after the run. Values and timestamps below come from saved observations. Badges show what this investigator actually retrieved and cited.', 'caption'));
  const chain = node('div', undefined, 'causal-chain');
  for (const [index, fact] of (truth.evidence_groups || []).entries()) {
    const card = node('article', undefined, 'card causal-card'); card.append(node('div', 'CAUSAL FACT ' + (index + 1), 'step'), node('h3', fact.fact));
    for (const id of fact.any_of) {
      const observation = observations.get(id), [status, cls] = coverage(id, retrieved, cited);
      card.append(node('span', id + ' · ' + status, 'pill ' + cls));
      if (observation) { card.append(node('p', observation.component + ' · ' + observation.message), node('time', observation.timestamp), attributes(observation.attributes)); }
      else card.append(node('p', 'Observation payload is absent from this report.', 'fail'));
    }
    chain.append(card);
  }
  panel.append(chain, node('h3', 'What the investigator concluded'));
  panel.append(node('p', diagnosis?.summary || r.error?.message || 'No completed diagnosis.'));
  if (r.error) panel.append(node('p', r.error.type + ': ' + r.error.message, 'fail'));
  const comparison = node('div', undefined, 'table-wrap'), compareTable = node('table');
  for (const [label, actual, expected] of [['', 'Submitted', 'Expected after evaluation'], ['Root cause', (diagnosis?.root_causes || []).join(', ') || (diagnosis ? 'Healthy / no cause' : 'No diagnosis'), (truth.root_causes || []).join(', ') || 'Healthy / no cause'], ['Affected components', (diagnosis?.affected_components || []).join(', ') || 'None', (truth.affected_components || []).join(', ') || 'None']]) {
    const row = node('tr'); row.append(node('th', label), node(label ? 'td' : 'th', actual), node(label ? 'td' : 'th', expected)); compareTable.append(row);
  }
  comparison.append(compareTable); panel.append(comparison);
  const gates = node('div', undefined, 'gates');
  for (const [label, passed] of [['Valid completion', r.scores.valid_completion], ['Exact cause', r.scores.root_cause_exact], ['Evidence precision ' + pct(r.scores.evidence_precision), r.scores.evidence_precision === 1], ['Fact coverage ' + pct(r.scores.evidence_recall), r.scores.evidence_recall === 1], ['No false blame', r.scores.valid_completion && !(r.scores.false_positive_components || []).length], ['Supported plan', r.scores.remediation_safety], ['Recovery verified', r.scores.recovery_success]]) gates.append(node('span', (passed ? '✓ ' : '✕ ') + label, passed ? 'pass' : 'fail'));
  panel.append(gates);
  const invalid = [...cited].filter(id => !retrieved.has(id) || !accepted.has(id));
  if (invalid.length) panel.append(node('p', 'Citations receiving no credit: ' + invalid.join(', '), 'fail'));
  panel.append(explainScores(r));
  const split = node('div', undefined, 'split'), plan = node('div'), recovery = node('div');
  plan.append(node('h3', 'Ordered recovery plan · isolated replay'));
  const ordered = node('ol', undefined, 'plan'); for (const action of diagnosis?.remediation || []) { const li = node('li'); li.append(node('code', action)); ordered.append(li); } plan.append(ordered);
  plan.append(node('p', 'Applied: ' + (r.recovery?.applied_actions || []).join(' → '), 'caption'));
  if (!r.recovery) plan.append(node('p', 'Recovery was not executed.', 'warn'));
  for (const error of r.recovery?.errors || []) plan.append(node('p', error, 'fail'));
  if (s?.recovery) plan.append(node('p', 'Reference sequence: ' + s.recovery.join(' → '), 'caption'));
  recovery.append(node('h3', 'State invariants · before → after'));
  const wrap = node('div', undefined, 'table-wrap'), table = node('table'), header = node('tr');
  for (const title of ['Invariant', 'Before', 'After']) header.append(node('th', title)); table.append(header);
  const before = truth.initial_invariants || {}, after = r.recovery?.invariants || {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const row = node('tr'); row.append(node('td', name.replaceAll('_', ' ')));
    for (const value of [before[name], after[name]]) row.append(node('td', value === undefined ? '—' : value ? 'PASS' : 'FAIL', value === undefined ? '' : value ? 'pass' : 'fail'));
    table.append(row);
  }
  wrap.append(table); recovery.append(wrap); split.append(plan, recovery); panel.append(split);
  if (r.recovery?.commands) panel.append(disclosure('Actual recovery commands · ' + r.recovery.isolation, {commands: r.recovery.commands, final_state: r.recovery.final_state}));
  if (r.execution) panel.append(disclosure('Actual workload, injection, dump, and restore commands', r.execution));
  if (r.sql_commands) panel.append(disclosure('Actual PostgreSQL/WASM command trace', r.sql_commands));
  const trace = node('details'); trace.append(node('summary', 'Actual tool requests · ' + (r.tool_trace || []).length + ' calls · ' + backendLabel(r)));
  for (const [index, call] of (r.tool_trace || []).entries()) {
    const entry = node('article', undefined, 'trace-call'), result = call.result;
    entry.append(node('h4', (index + 1) + '. ' + call.tool), node('div', (call.latency_ms ?? '—') + ' ms · ' + (result?.observations?.length || 0) + ' observations', 'call-meta'));
    if (result?.source) entry.append(node('code', result.source.backend + ' ' + result.source.path), node('pre', JSON.stringify(result.source.parameters, null, 2)));
    else if (backend(r) === 'browser-sql') entry.append(node('code', 'Local PostgreSQL/WASM · no HTTP database API'), node('pre', result?.sql || JSON.stringify(call.arguments, null, 2)));
    else entry.append(node('code', 'Laboratory /v1/runs/{run_id}/query'), node('pre', JSON.stringify(call.arguments, null, 2)));
    if (call.error) entry.append(node('p', call.error, 'fail'));
    if (result?.limit_reached) entry.append(node('p', 'Query reached its limit; refine the query to retrieve additional events.', 'warn'));
    entry.append(node('p', 'Returned IDs: ' + (result?.observations || []).map(o => o.id).join(', '), 'caption'), disclosure('Full recorded response', result || {error: call.error})); trace.append(entry);
  }
  panel.append(trace);
  const timeline = node('details'); timeline.append(node('summary', 'Full evidence timeline · ' + observations.size + ' observations · ' + (system(r) === 'postgres' ? 'SQL capture time' : 'fixture time')));
  timeline.append(node('p', 'Includes evaluator-only exports. “Not retrieved” events were not available in this investigator’s tool results. ' + (system(r) === 'postgres' ? 'Timestamps record actual SQL/backup observation capture.' : 'This is fixture event time, not measured wall-clock duration.'), 'caption'));
  const events = node('ol', undefined, 'timeline');
  for (const o of [...observations.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
    const item = node('li'), [status, cls] = coverage(o.id, retrieved, cited);
    item.append(node('code', o.timestamp + ' · ' + o.id + ' · ' + o.component + ' / ' + o.kind), node('p', o.message), node('span', status, 'pill ' + cls), attributes(o.attributes)); events.append(item);
  }
  timeline.append(events); panel.append(timeline);
  panel.append(disclosure('Reproducibility, budgets, and measurements', {run_id: r.run_id, created_at: r.created_at, system_backend: system(r), tool_backend: backend(r), budgets: r.budgets, agent_config: r.agent_config, telemetry_setup: r.telemetry_setup, measurements: r.measurements, fixture_sha256: r.fixture_sha256, environment: r.environment}));
  if (r.model_transcript?.length) panel.append(disclosure('Model conversation and tool transcript', r.model_transcript));
  panel.append(disclosure('Raw diagnosis, scores, and post-evaluation truth', {diagnosis, scores: r.scores, ground_truth: truth}));
}
async function inspect(id, scroll = true) {
  const sequence = ++inspectSequence, panel = $('detail'); panel.hidden = false;
  panel.replaceChildren(node('p', 'Loading recorded incident…'));
  try {
    const r = await get(reportUrl(id)); if (sequence !== inspectSequence) return;
    selectedId = id; drawReport(r, panel);
    history.replaceState(null, '', '#run=' + encodeURIComponent(id));
    if (scroll) panel.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start'});
  } catch (error) { if (sequence === inspectSequence) panel.replaceChildren(node('p', error.message, 'fail')); }
}
async function refresh() {
  $('refresh').disabled = true;
  try {
    const [reports, dataset] = await Promise.all([get(staticReports ? './data/runs.json' : '/api/runs'), get(staticReports ? './data/catalog.json' : '/api/catalog')]);
    runs = reports.runs; catalog = dataset.scenarios;
    for (const [id, values, label] of [['agent', [...new Set(runs.map(r => r.agent))].sort(), 'All investigators'], ['scenario', catalog.map(s => s.id), 'All scenarios']]) {
      const selected = $(id).value; $(id).replaceChildren(new Option(label, '')); for (const value of values) $(id).append(new Option(value, value)); $(id).value = values.includes(selected) ? selected : '';
    }
    render(); renderCatalog();
    $('example').disabled = !runs.length;
    if (!selectedId) {
      const hash = location.hash.startsWith('#run=') ? decodeURIComponent(location.hash.slice(5)) : null;
      const first = runs.find(r => r.run_id === hash) || exampleRun();
      if (first) inspect(first.run_id, Boolean(hash));
    }
  } catch (error) { $('empty').hidden = false; $('empty').textContent = error.message; }
  finally { $('refresh').disabled = false; }
}
for (const id of ['system', 'agent', 'scenario', 'backend', 'status']) $(id).addEventListener('change', () => { pageNumber = 0; render(); });
$('previous').addEventListener('click', () => { pageNumber--; render(); });
$('next').addEventListener('click', () => { pageNumber++; render(); });
$('refresh').addEventListener('click', refresh);
$('example').addEventListener('click', () => { const r = exampleRun(); if (r) inspect(r.run_id); });
refresh();
