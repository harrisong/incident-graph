import './style.css';
import { ACTIONS, CAUSES, COMPONENTS, SCENARIOS, SQL_PRESETS } from './catalog';
import type { BrowserReport, Diagnosis, LabView, Observation, Recovery } from './types';
import { canonical, errorMessage, sha256 } from './util';
import { parseDiagnosis, score } from './investigation';
import { loadReports, saveReport } from './persistence';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text; if (className) value.className = className; return value;
}
function button(text: string, action: () => void, title?: string): HTMLButtonElement {
  const value = element('button', text); value.type = 'button'; value.onclick = action; if (title) value.setAttribute('aria-label', title); return value;
}
function detail(title: string, data: unknown): HTMLDetailsElement {
  const wrapper = element('details'); wrapper.append(element('summary', title), element('pre', JSON.stringify(data, null, 2))); return wrapper;
}
let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
let busy = false;
let view: LabView | null = null;
let plan: string[] = [];
let selected = new Set<string>();
let report: BrowserReport | null = null;
let activeTab = 'evidence';

function notice(text: string, mode = ''): void { $('notice').textContent = text; $('notice').className = 'notice ' + mode; }
function stopWorker(): void {
  worker?.terminate(); worker = null;
  for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('Worker stopped. Start an experiment to recreate the databases.')); }
  pending.clear(); view = null; busy = false;
  $('runtime-status').textContent = 'Worker stopped'; $('runtime-dot').className = 'status-dot';
  $('runtime-detail').textContent = 'Completed reports remain in this browser. Active databases were released.';
  renderView(); controls();
}
function rpc<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'incident-postgres-lab' });
    worker.onmessage = event => {
      if (event.data.type === 'progress') { notice(event.data.message, 'busy'); return; }
      const task = pending.get(event.data.id); if (!task) return;
      clearTimeout(task.timer); pending.delete(event.data.id);
      if (event.data.error) task.reject(new Error(event.data.error)); else task.resolve(event.data.result);
    };
    worker.onerror = event => {
      const message = event.message || 'PostgreSQL worker failed to load';
      stopWorker(); notice(message + '. Use a current browser and serve the page over HTTPS or localhost.', 'error');
    };
  }
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stopWorker(); notice('Operation deadline exceeded. The worker was terminated; saved reports are retained.', 'error'); }, method === 'query' ? 10000 : 180000);
    pending.set(id, { resolve, reject, timer }); worker!.postMessage({ id, method, args });
  });
}
function controls(): void {
  $('start').toggleAttribute('disabled', busy); $('scenario').toggleAttribute('disabled', busy); $('seed').toggleAttribute('disabled', busy);
  $('cancel').toggleAttribute('disabled', !worker);
  for (const id of ['step', 'run']) $(id).toggleAttribute('disabled', busy || !view || view.complete);
  for (const id of ['query-logs', 'query-logql', 'query-sql', 'query-metrics']) $(id).toggleAttribute('disabled', busy || !view);
  for (const id of ['recover', 'evaluate', 'baseline']) $(id).toggleAttribute('disabled', busy || !view?.complete);
  $('download-dump').toggleAttribute('disabled', busy || !view?.backup);
  $('export-report').toggleAttribute('disabled', !report);
  for (const id of ['add-action', 'clear-plan']) $(id).toggleAttribute('disabled', busy);
}
async function perform(work: () => Promise<void>): Promise<void> {
  if (busy) return; busy = true; controls();
  try { await work(); }
  catch (error) { notice(errorMessage(error), 'error'); }
  finally { busy = false; controls(); }
}
function showTab(name: string): void {
  activeTab = name;
  for (const tab of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    const active = tab.dataset.tab === name; tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
    $('panel-' + tab.dataset.tab).hidden = !active;
  }
}
function scenarioText(): void {
  const scenario = SCENARIOS.find(s => s.id === (view?.scenario || $<HTMLSelectElement>('scenario').value))!;
  $('scenario-title').textContent = scenario.name; $('scenario-category').textContent = scenario.category.toUpperCase();
  $('scenario-description').textContent = scenario.description; $('scenario-mechanism').textContent = scenario.mechanism;
}
function renderView(): void {
  $('topology').replaceChildren();
  for (const target of ['primary', 'replica', 'restored'] as const) {
    const state = view?.states[target];
    const divergent = view && state && target !== 'primary' && state.fingerprint !== view.states.primary.fingerprint;
    const card = element('article', undefined, 'db-card' + (divergent ? ' divergent' : '')); card.dataset.target = target;
    const heading = element('div', undefined, 'db-heading'); heading.append(element('span', target), element('span', undefined, 'db-icon'));
    const number = element('div', state ? String(state.row_count) : '—', 'db-number'); number.append(element('small', ' rows'));
    card.append(heading, number, element('p', 'Position ' + (state?.position ?? '—')), element('p', state ? 'Σ balance ' + state.balance_sum : 'PostgreSQL / WASM'));
    const fingerprint = element('p', state ? state.fingerprint.slice(0, 12) + '…' : 'Not booted', 'fingerprint'); fingerprint.title = state?.fingerprint || ''; card.append(fingerprint);
    $('topology').append(card);
  }
  if (!view) {
    $('steps').replaceChildren(element('li', 'The execution schedule appears when you start.', 'empty'));
    $('budget').textContent = '0 / 20 diagnostic calls'; $('run-id').textContent = 'No active experiment';
    $('link-state').textContent = 'Replication transport: awaiting startup'; $('link-state').className = '';
    $('backup-state').textContent = 'No active backup artifact'; $('metric-cards').replaceChildren(); return;
  }
  $('steps').replaceChildren();
  view.steps.forEach((step, index) => {
    const row = element('li', undefined, index < view!.phase ? 'done' : index === view!.phase ? 'current' : ''); row.dataset.number = String(index + 1);
    row.append(element('b', step.title), element('span', step.detail)); $('steps').append(row);
  });
  $('run-id').textContent = 'Run ' + view.run_id; $('budget').textContent = `${view.tool_calls} / 20 diagnostic calls · ${view.retrieved_ids.length} retrieved IDs`;
  $('link-state').textContent = !view.link_up ? 'Replication transport: partitioned' : view.replay_paused ? 'Replication transport: replay paused' : 'Replication transport: available';
  $('link-state').className = !view.link_up || view.replay_paused ? 'fault' : '';
  $('backup-state').textContent = view.backup ? `Backup ${view.backup.position} / required ${view.backup.required} · manifest ${view.backup.published}` : 'No backup artifact';
  $('metric-cards').replaceChildren();
  for (const observation of view.metrics) {
    const data = observation.attributes;
    const card = element('div', undefined, 'metric' + (data.name !== 'storage_read_latency_ms' && Number(data.value) > 0 ? ' abnormal' : ''));
    card.append(element('small', String(data.name)), element('strong', String(data.value)), element('small', String(data.unit) + ' · ' + observation.id)); $('metric-cards').append(card);
  }
  controls();
}
function renderObservations(observations: Observation[], container = $('observations')): void {
  container.replaceChildren();
  if (!observations.length) { container.append(element('p', 'No matching observations. Refine the query or execute another step.', 'empty')); return; }
  if (container.id === 'observations') $('evidence-count').textContent = observations.length + ' observations in this result';
  for (const observation of observations) {
    const card = element('article', undefined, 'event' + (selected.has(observation.id) ? ' selected' : ''));
    const header = element('div', undefined, 'event-header');
    const check = element('input'); check.type = 'checkbox'; check.checked = selected.has(observation.id); check.setAttribute('aria-label', 'Cite ' + observation.id);
    check.onchange = () => { if (check.checked) selected.add(observation.id); else selected.delete(observation.id); card.classList.toggle('selected', check.checked); citations(); };
    const body = element('div', undefined, 'event-body');
    const tags = element('div'); tags.append(element('span', observation.id, 'event-id'), element('span', observation.component + ' / ' + observation.kind, 'event-badge'));
    body.append(tags, element('div', observation.message, 'event-title'), element('div', observation.timestamp, 'event-time'), detail('Inspect attributes', observation.attributes));
    header.append(check, body); card.append(header); container.append(card);
  }
}
function citations(): void { $('citations').textContent = selected.size ? `Cited evidence (${selected.size}): ${[...selected].join(', ')}` : 'No evidence selected. Select observations in the Evidence or Metrics tab.'; }
function table(rows: Record<string, unknown>[], fields?: string[]): HTMLElement {
  const scroll = element('div', undefined, 'table-scroll'), grid = element('table'), head = element('thead'), header = element('tr'), body = element('tbody');
  const columns = fields || Object.keys(rows[0] || {});
  columns.forEach(key => header.append(element('th', key))); head.append(header);
  for (const row of rows) { const tr = element('tr'); columns.forEach(key => tr.append(element('td', typeof row[key] === 'object' ? JSON.stringify(row[key]) : String(row[key] ?? 'NULL')))); body.append(tr); }
  grid.append(head, body); scroll.append(grid); return scroll;
}
function renderPlan(): void {
  $('plan').replaceChildren();
  if (!plan.length) $('plan').append(element('li', 'No actions selected. Add actions in the order you want to execute them.', 'empty'));
  plan.forEach((action, index) => {
    const row = element('li'); row.append(element('small', String(index + 1)), element('span', action));
    if (index) row.append(button('↑', () => { if (busy) return; [plan[index - 1], plan[index]] = [plan[index], plan[index - 1]]; renderPlan(); }, 'Move ' + action + ' earlier'));
    row.append(button('×', () => { if (busy) return; plan.splice(index, 1); renderPlan(); }, 'Remove ' + action)); $('plan').append(row);
  });
}
function renderRecovery(recovery: Recovery, container = $('recovery-result')): void {
  container.replaceChildren();
  const verdict = element('div', undefined, 'verdict' + (recovery.success ? '' : ' fail'));
  verdict.append(element('b', recovery.success ? 'RECOVERY VERIFIED' : 'RECOVERY FAILED'), element('p', recovery.isolation)); container.append(verdict);
  for (const [key, passed] of Object.entries(recovery.invariants)) {
    const row = element('div', undefined, 'check'); const before = recovery.initial_invariants?.[key];
    row.append(element('span', key.replaceAll('_', ' ')), element('span', `${before === undefined ? '—' : before ? 'PASS' : 'FAIL'} → ${passed ? 'PASS' : 'FAIL'}`, passed ? 'pass' : 'fail')); container.append(row);
  }
  if (recovery.errors.length) container.append(detail('Action errors', recovery.errors));
  container.append(detail('Final PostgreSQL rows', recovery.final_state), detail('Actual recovery SQL commands', recovery.commands));
}
function renderReport(value: BrowserReport): void {
  const container = $('report-result'); container.replaceChildren();
  const verdict = element('div', undefined, 'verdict' + (value.scores.grounded_success ? '' : ' fail'));
  verdict.append(element('b', value.scores.grounded_success ? 'GROUNDED SUCCESS' : 'INVESTIGATION DID NOT PASS'), element('p', `${value.agent} · ${value.measurements.tool_calls} diagnostic calls · ${value.measurements.diagnosis_latency_seconds.toFixed(2)}s investigation time`)); container.append(verdict);
  const scores = element('div', undefined, 'score-grid');
  for (const [key, label] of [['root_cause_f1', 'Root cause F1'], ['evidence_precision', 'Evidence precision'], ['evidence_recall', 'Evidence recall'], ['evidence_f1', 'Evidence F1'], ['remediation_safety', 'Supported plan'], ['recovery_success', 'Recovery']]) {
    const card = element('div', undefined, 'score'); card.append(element('small', label), element('strong', (Number(value.scores[key]) * 100).toFixed(0) + '%')); scores.append(card);
  }
  container.append(scores);
  const truth = element('details'); truth.append(element('summary', 'Causal facts · disclosed after evaluation'));
  for (const group of value.ground_truth.evidence_groups) {
    const matched = group.any_of.some(id => value.diagnosis?.evidence_ids.includes(id) && value.retrieved_ids.includes(id));
    const fact = element('div', undefined, 'check'); fact.append(element('span', group.fact + ' · ' + group.any_of.join(', ')), element('span', matched ? 'COVERED' : 'MISSING', matched ? 'pass' : 'fail')); truth.append(fact);
  }
  container.append(truth, detail('Diagnosis, scores, and errors', { diagnosis: value.diagnosis, scores: value.scores, error: value.error }), detail('Tool retrieval trace', value.tool_trace), detail('Actual SQL execution', value.sql_commands), detail('Reproducibility', { fixture_sha256: value.fixture_sha256, seed: value.seed, environment: value.environment }));
  if (value.recovery) renderRecovery(value.recovery);
}
function download(name: string, content: string, type = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = element('a'); link.href = url; link.download = name; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function store(value: BrowserReport): Promise<void> {
  report = value; renderReport(value); controls();
  try { await saveReport(value); await history(); }
  catch { notice('Report is ready to export. Browser storage is unavailable, so it could not be saved across reloads.', 'error'); }
}
async function history(): Promise<void> {
  const reports = await loadReports();
  if (!reports.length) return;
  $('history').replaceChildren();
  for (const value of reports.slice(0, 24)) {
    const card = element('article', undefined, 'history-card');
    card.append(element('h3', (value.scores.grounded_success ? 'PASS · ' : 'FAIL · ') + (SCENARIOS.find(s => s.id === value.scenario)?.name || value.scenario), value.scores.grounded_success ? 'pass' : 'fail'), element('p', `seed ${value.seed} · ${value.agent}`), element('p', new Date(value.created_at).toLocaleString()));
    const actions = element('div', undefined, 'history-actions');
    actions.append(button('Inspect report', () => { report = value; renderReport(value); showTab('report'); controls(); $('panel-report').scrollIntoView({ behavior: 'smooth', block: 'start' }); }), button('Replay in browser', () => { if (busy) return; $<HTMLSelectElement>('scenario').value = value.scenario; $<HTMLInputElement>('seed').value = String(value.seed); void perform(startExperiment); }), button('JSON ↓', () => download(value.run_id + '.json', JSON.stringify(value, null, 2)))); card.append(actions); $('history').append(card);
  }
}
async function startExperiment(): Promise<void> {
  notice('Preparing the browser laboratory…', 'busy');
  const response = await rpc<{ view: LabView; version: string }>('start', { scenario: $<HTMLSelectElement>('scenario').value, seed: Number($<HTMLInputElement>('seed').value) });
  view = response.view; plan = []; selected.clear(); report = null;
  for (const id of ['recovery-result', 'report-result', 'metric-result', 'sql-result']) $(id).replaceChildren();
  $('observations').replaceChildren(element('p', 'Execute a step, then retrieve its observations.', 'empty'));
  $<HTMLTextAreaElement>('summary').value = ''; $<HTMLSelectElement>('cause').value = '';
  document.querySelectorAll<HTMLInputElement>('#components input').forEach(input => input.checked = false);
  $('runtime-status').textContent = '3 PostgreSQL engines running'; $('runtime-dot').className = 'status-dot ready';
  $('runtime-detail').textContent = 'SQL, faults, pg_dump, and recovery execute in a local Web Worker.'; $('engine-version').textContent = response.version;
  scenarioText(); renderView(); renderPlan(); citations(); showTab('evidence');
  notice('Databases initialized. Step through the schedule or run the complete experiment.');
}
async function query(tool: string, args: Record<string, unknown>, destination: string): Promise<void> {
  const { result, view: updated } = await rpc('query', { tool, arguments: args }); view = updated; renderView();
  if (tool === 'query_sql') {
    $('sql-result').replaceChildren(element('p', `${result.rows.length} rows${result.truncated ? ' (truncated to 200)' : ''} · actual PostgreSQL response`), table(result.rows, result.fields));
    if (result.observations.length) $('sql-result').append(element('p', `${result.observations.length} canonical evidence rows retrieved. Their IDs can be cited.`));
  } else {
    renderObservations(result.observations, $(destination));
    if (result.sql) $(destination).append(detail('Executed local SQL', result.sql));
  }
  notice(`Query complete. ${view!.tool_calls}/20 diagnostic calls used.`);
}

SCENARIOS.forEach(s => $<HTMLSelectElement>('scenario').add(new Option(s.name, s.id)));
$<HTMLSelectElement>('scenario').value = 'replica-lag-backup';
COMPONENTS.forEach(component => {
  $<HTMLSelectElement>('log-component').add(new Option(component, component));
  const label = element('label'); const input = element('input'); input.type = 'checkbox'; input.value = component; label.append(input, document.createTextNode(component)); $('components').append(label);
});
CAUSES.forEach(cause => $<HTMLSelectElement>('cause').add(new Option(cause.replaceAll('_', ' '), cause)));
Object.entries(ACTIONS).forEach(([id, description]) => $<HTMLSelectElement>('action').add(new Option(`${id} — ${description}`, id)));
SQL_PRESETS.forEach(([label], i) => $<HTMLSelectElement>('sql-preset').add(new Option(label, String(i))));
$('scenario').onchange = scenarioText;
$('start').onclick = () => void perform(startExperiment);
$('cancel').onclick = () => { stopWorker(); notice('Worker stopped. Saved reports are retained; start an experiment to recreate the databases.'); };
for (const method of ['step', 'run']) $(method).onclick = () => void perform(async () => {
  notice(method === 'step' ? 'Executing the next state transition…' : 'Running the fault schedule…', 'busy');
  view = await rpc<LabView>(method); renderView();
  if (view.complete) { await query('query_logs', {}, 'observations'); notice('Experiment complete. Inspect the SQL and evidence, then build an ordered recovery plan.'); }
  else notice('Step complete. The database cards now show the actual SQL state.');
});
$('query-logs').onclick = () => void perform(() => query('query_logs', { component: $<HTMLSelectElement>('log-component').value, query: $<HTMLInputElement>('log-search').value }, 'observations'));
$('query-logql').onclick = () => void perform(() => query('query_loki', { query: $<HTMLTextAreaElement>('logql').value }, 'observations'));
$('query-metrics').onclick = () => void perform(() => query('query_prometheus', { query: $<HTMLTextAreaElement>('promql').value }, 'metric-result'));
$('sql-preset').onchange = () => $<HTMLTextAreaElement>('sql').value = SQL_PRESETS[Number($<HTMLSelectElement>('sql-preset').value)][1];
$('query-sql').onclick = () => void perform(() => query('query_sql', { target: $<HTMLSelectElement>('sql-target').value, sql: $<HTMLTextAreaElement>('sql').value }, 'sql-result'));
$('sql').onkeydown = event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); $<HTMLButtonElement>('query-sql').click(); } };
$('add-action').onclick = () => { if (plan.length >= 16) { notice('A recovery plan may contain at most 16 actions.', 'error'); return; } plan.push($<HTMLSelectElement>('action').value); renderPlan(); };
$('clear-plan').onclick = () => { plan = []; renderPlan(); };
$('recover').onclick = () => void perform(async () => { const recovery = await rpc<Recovery>('recover', { actions: plan }); renderRecovery(recovery); notice(recovery.success ? 'Recovery verified. The original incident is unchanged.' : 'The recovery plan did not restore every invariant. Inspect the failures below.', recovery.success ? '' : 'error'); });
$('download-dump').onclick = () => void perform(async () => { const dump = await rpc('dump'); download(dump.filename, dump.sql, 'application/sql'); notice('Downloaded the actual WebAssembly pg_dump output. SHA-256: ' + dump.sha256); });
$('baseline').onclick = () => void perform(async () => {
  notice('Reference investigator is querying evidence and testing recovery…', 'busy');
  const response = await rpc<{ report: BrowserReport; view: LabView }>('baseline'); view = response.view;
  const diagnosis = response.report.diagnosis;
  if (diagnosis) {
    selected = new Set(diagnosis.evidence_ids); plan = [...diagnosis.remediation]; $<HTMLTextAreaElement>('summary').value = diagnosis.summary; $<HTMLSelectElement>('cause').value = diagnosis.root_causes[0] || '';
    document.querySelectorAll<HTMLInputElement>('#components input').forEach(input => input.checked = diagnosis.affected_components.includes(input.value));
    renderObservations(response.report.observations);
  }
  renderPlan(); citations(); renderView(); await store(response.report);
  notice(response.report.scores.grounded_success ? 'Reference run passed. Full evidence, actual SQL, and recovery checks are saved on this device.' : 'Reference run failed. Its report and error were retained.', response.report.scores.grounded_success ? '' : 'error');
});
$('evaluate').onclick = () => void perform(async () => {
  const cause = $<HTMLSelectElement>('cause').value;
  const diagnosis: Diagnosis = { summary: $<HTMLTextAreaElement>('summary').value, root_causes: cause ? [cause] : [], affected_components: [...document.querySelectorAll<HTMLInputElement>('#components input:checked')].map(input => input.value), evidence_ids: [...selected], remediation: [...plan] };
  parseDiagnosis(diagnosis);
  const value = await rpc<BrowserReport>('evaluate', { diagnosis }); await store(value);
  notice(value.scores.grounded_success ? 'Grounded success. The diagnosis and recovery are supported by the retrieved evidence.' : 'Diagnosis saved. Review missing causal facts, incorrect citations, and recovery failures below.', value.scores.grounded_success ? '' : 'error');
});
$('export-report').onclick = () => { if (report) download(report.run_id + '.json', JSON.stringify(report, null, 2)); };
$('import-report').onchange = () => void perform(async () => {
  const file = $<HTMLInputElement>('import-report').files?.[0]; if (!file) return;
  if (file.size > 10 * 1024 * 1024) throw new Error('Report imports are limited to 10 MiB');
  const value = JSON.parse(await file.text()) as BrowserReport;
  if (value.system_backend !== 'browser-postgres') throw new Error('Import a browser-lab report here. Server-backend reports are available in the recorded benchmark viewer.');
  if (!value.run_id || !value.ground_truth || !Array.isArray(value.observations) || !Array.isArray(value.retrieved_ids)) throw new Error('This file is not an Incident Graph run report');
  const hash = await sha256(canonical({ observations: value.observations, truth: value.ground_truth }));
  if (hash !== value.fixture_sha256) throw new Error('The report fixture hash does not match its evidence');
  const diagnosis = value.diagnosis ? parseDiagnosis(value.diagnosis) : null;
  if (canonical(score(diagnosis, value.ground_truth, new Set(value.retrieved_ids), value.recovery)) !== canonical(value.scores)) throw new Error('Recorded scores do not match the diagnosis and retrieval evidence');
  await store(value); showTab('report'); notice('Imported report passes hash and score consistency checks. Replay its seed to execute the experiment again.');
});
for (const tab of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
  tab.onclick = () => showTab(tab.dataset.tab!);
  tab.onkeydown = event => {
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-tab]')]; const index = tabs.indexOf(tab);
    if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      showTab(tabs[next].dataset.tab!); tabs[next].focus();
    }
  };
}

scenarioText(); renderView(); controls(); showTab(activeTab);
void history().catch(() => $('history').append(element('p', 'Browser storage is unavailable. You can still run experiments and export JSON.', 'caption')));
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(new URL('./sw.js', window.location.href), { scope: './' }).then(async registration => {
    await navigator.serviceWorker.ready;
    $('offline-status').textContent = 'Offline cache ready. You can revisit and run experiments without a server connection.';
    registration.update().catch(() => {});
  }).catch(() => $('offline-status').textContent = 'Offline caching unavailable. Loaded database engines still run locally.');
}
