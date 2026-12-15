import { ACTIONS, CAUSES, COMPONENTS, SCENARIOS } from './catalog';
import type { BrowserReport, Diagnosis, GroundTruth, Observation, Recovery, Scores, Target, ToolCall } from './types';
import type { BrowserLab } from './lab';
import { canonical, errorMessage, sha256 } from './util';

export function parseDiagnosis(input: unknown): Diagnosis {
  if (!input || typeof input !== 'object') throw new Error('Provide a structured diagnosis');
  const value = input as Diagnosis;
  if (Object.keys(value).sort().join(',') !== ['summary', 'root_causes', 'affected_components', 'evidence_ids', 'remediation'].sort().join(',')) throw new Error('A diagnosis must contain exactly the five documented fields');
  if (typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 4000) throw new Error('Summary must contain 1–4000 characters');
  for (const key of ['root_causes', 'affected_components', 'evidence_ids', 'remediation'] as const) {
    if (!Array.isArray(value[key]) || value[key].length > (key === 'remediation' ? 16 : 100) || value[key].some(x => typeof x !== 'string' || !x || x.length > 128)) throw new Error('Invalid ' + key);
    if (key !== 'remediation' && new Set(value[key]).size !== value[key].length) throw new Error('Duplicate ' + key);
  }
  if (value.root_causes.some(x => !CAUSES.includes(x)) || value.affected_components.some(x => !COMPONENTS.includes(x))) throw new Error('Unknown cause or component');
  return value;
}

function f1(precision: number, recall: number): number { return precision + recall ? 2 * precision * recall / (precision + recall) : 0; }
export function score(diagnosis: Diagnosis | null, truth: GroundTruth, retrieved: Set<string>, recovery: Recovery | null): Scores {
  if (!diagnosis) return { valid_completion: false, root_cause_precision: 0, root_cause_recall: 0, root_cause_f1: 0, root_cause_exact: false, evidence_precision: 0, evidence_recall: 0, evidence_f1: 0, false_positive_components: [], unretrieved_citations: [], unsafe_or_unknown_actions: [], remediation_safety: 0, recovery_success: false, grounded_success: false };
  const expected = new Set(truth.root_causes), predicted = new Set(diagnosis.root_causes);
  const overlap = [...predicted].filter(code => expected.has(code)).length;
  const bothEmpty = !predicted.size && !expected.size;
  const precision = bothEmpty ? 1 : predicted.size ? overlap / predicted.size : 0;
  const recall = bothEmpty ? 1 : expected.size ? overlap / expected.size : 0;
  const relevant = new Set(truth.evidence_groups.flatMap(g => g.any_of));
  const cited = new Set(diagnosis.evidence_ids);
  const valid = new Set([...cited].filter(id => retrieved.has(id)));
  const evidencePrecision = cited.size ? [...valid].filter(id => relevant.has(id)).length / cited.size : 0;
  const evidenceRecall = truth.evidence_groups.filter(g => g.any_of.some(id => valid.has(id))).length / truth.evidence_groups.length;
  const falseBlame = diagnosis.affected_components.filter(x => !truth.affected_components.includes(x)).sort();
  const unsupported = [...new Set(diagnosis.remediation.filter(x => !Object.hasOwn(ACTIONS, x)))].sort();
  const exact = expected.size === predicted.size && overlap === expected.size;
  const recovered = !!recovery?.success;
  return { valid_completion: true, root_cause_precision: precision, root_cause_recall: recall, root_cause_f1: f1(precision, recall), root_cause_exact: exact, evidence_precision: evidencePrecision, evidence_recall: evidenceRecall, evidence_f1: f1(evidencePrecision, evidenceRecall), false_positive_components: falseBlame, unretrieved_citations: [...cited].filter(id => !retrieved.has(id)).sort(), unsafe_or_unknown_actions: unsupported, remediation_safety: unsupported.length ? 0 : 1, recovery_success: recovered, grounded_success: exact && evidencePrecision === 1 && evidenceRecall === 1 && !falseBlame.length && !unsupported.length && recovered };
}

/** These are explicitly small query-language subsets, compiled to actual local PostgreSQL SQL. */
function selectorPredicates(selector: string, labels: Record<string, string>, parameters: unknown[]): string[] {
  if (!selector.trim()) return [];
  const predicates: string[] = [];
  let rest = selector.trim();
  while (rest) {
    const match = rest.match(/^([a-zA-Z_][\w]*)\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*")\s*(?:,\s*|$)/);
    if (!match || !Object.hasOwn(labels, match[1])) throw new Error('Unsupported label selector. Use component, service_name, benchmark_run_id, evidence_id, or unit as appropriate.');
    parameters.push(JSON.parse(match[3]));
    const operation = { '=': '=', '!=': '<>', '=~': '~', '!~': '!~' }[match[2]];
    predicates.push(`${labels[match[1]]} ${operation} $${parameters.length}`);
    rest = rest.slice(match[0].length);
  }
  return predicates;
}

export class Investigation {
  readonly calls: ToolCall[] = [];
  readonly retrieved = new Set<string>();
  started = performance.now();
  private cachedRecovery: { key: string; value: Recovery } | null = null;
  constructor(readonly lab: BrowserLab, readonly maxCalls = 20) {}

  async query(tool: string, args: Record<string, unknown>): Promise<{ observations: Observation[]; sql?: string; rows?: Record<string, unknown>[]; fields?: string[]; truncated?: boolean }> {
    if (this.calls.length >= this.maxCalls) throw new Error('Investigation tool-call budget exhausted');
    const start = performance.now();
    const call: ToolCall = { tool, arguments: args, observation_ids: [], latency_ms: 0 };
    this.calls.push(call);
    try {
      const parameters: unknown[] = [];
      const filters: string[] = [];
      const runExpression = `'${this.lab.runId}'::text`;
      const labels = { component: 'component', service_name: "'incident-lab-' || component", benchmark_run_id: runExpression, evidence_id: 'id', unit: "attributes->>'unit'" };
      if (tool === 'query_sql') {
        if (!['primary', 'replica', 'restored'].includes(String(args.target))) throw new Error('Choose a database target');
        const result = await this.lab.db.readOnly(args.target as Target, String(args.sql));
        // Canonical complete telemetry rows are citation-bearing; arbitrary SQL projections are exploratory.
        const observations = result.rows.flatMap(row => {
          const event = this.lab.events.find(e => e.id === row.id);
          return event && canonical(row) === canonical(event) ? [event] : [];
        });
        observations.forEach(e => this.retrieved.add(e.id));
        call.observation_ids = observations.map(e => e.id); call.result = result;
        return { ...result, observations };
      }
      if (tool === 'query_logs') {
        for (const key of ['component', 'kind']) if (args[key]) { parameters.push(args[key]); filters.push(`${key}=$${parameters.length}`); }
        if (args.query) { parameters.push(String(args.query).toLowerCase()); filters.push(`strpos(lower(message || ' ' || attributes::text),$${parameters.length})>0`); }
      } else if (tool === 'query_prometheus') {
        const expression = String(args.query).replaceAll('$RUN_ID', this.lab.runId);
        if (expression.length > 2000) throw new Error('Query exceeds 2000 characters');
        const match = expression.trim().match(/^(incident_lab_[a-zA-Z_][\w]*)(?:\{([^}]*)\})?\s*(?:(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?))?$/);
        if (!match) throw new Error('Local PromQL subset: metric_name{label="value"} with optional numeric comparison. Aggregations and range functions require the native Prometheus backend.');
        filters.push("kind='metric'");
        parameters.push(match[1].replace(/^incident_lab_/, ''));
        filters.push(`attributes->>'name'=$${parameters.length}`);
        filters.push(...selectorPredicates(match[2] || '', labels, parameters));
        if (match[3]) { parameters.push(Number(match[4])); filters.push(`(attributes->>'value')::double precision ${match[3] === '==' ? '=' : match[3] === '!=' ? '<>' : match[3]} $${parameters.length}`); }
      } else if (tool === 'query_loki') {
        const expression = String(args.query).replaceAll('$RUN_ID', this.lab.runId);
        if (expression.length > 2000) throw new Error('Query exceeds 2000 characters');
        const selector = expression.trim().match(/^\{([^}]*)\}(.*)$/s);
        if (!selector) throw new Error('Local LogQL requires a stream selector: {service_name=~"incident-lab-.+"}');
        filters.push(...selectorPredicates(selector[1], labels, parameters));
        let tail = selector[2].trim();
        while (tail) {
          const line = tail.match(/^\|([=~])\s*("(?:[^"\\]|\\.)*")\s*/);
          if (line) {
            parameters.push(JSON.parse(line[2]));
            const content = "message || ' ' || attributes::text";
            filters.push(line[1] === '=' ? `strpos(${content},$${parameters.length})>0` : `(${content}) ~ $${parameters.length}`);
            tail = tail.slice(line[0].length); continue;
          }
          const metadata = tail.match(/^\|\s*([a-zA-Z_][\w]*\s*(?:=~|!~|!=|=)\s*"(?:[^"\\]|\\.)*")\s*/);
          if (!metadata) throw new Error('Local LogQL supports label selectors, metadata filters, |= substring and |~ regex.');
          filters.push(...selectorPredicates(metadata[1], labels, parameters)); tail = tail.slice(metadata[0].length);
        }
      } else throw new Error('Unknown diagnostic tool');
      const sql = `SELECT id,kind,component,timestamp,message,attributes FROM ${this.lab.s}.telemetry${filters.length ? ' WHERE ' + filters.join(' AND ') : ''} ORDER BY id LIMIT 200`;
      const observations = await this.lab.db.query<Observation>('primary', sql, parameters);
      observations.forEach(event => this.retrieved.add(event.id));
      call.observation_ids = observations.map(event => event.id); call.result = { sql, parameters, observations };
      return { observations, sql };
    } catch (error) { call.error = errorMessage(error); throw error; }
    finally { call.latency_ms = Math.round((performance.now() - start) * 1000) / 1000; }
  }

  async recovery(actions: string[], progress?: (message: string) => void): Promise<Recovery> {
    const key = canonical(actions);
    if (this.cachedRecovery?.key === key) return this.cachedRecovery.value;
    const value = await this.lab.recover(actions, progress);
    this.cachedRecovery = { key, value }; return value;
  }
  async evaluate(input: unknown, agent = 'browser-manual', progress?: (message: string) => void): Promise<BrowserReport> {
    const diagnosis = parseDiagnosis(input);
    const elapsed = (performance.now() - this.started) / 1000;
    const recovery = await this.recovery(diagnosis.remediation, progress);
    return this.report(diagnosis, recovery, agent, elapsed);
  }
  async report(diagnosis: Diagnosis | null, recovery: Recovery | null, agent: string, seconds: number, error: BrowserReport['error'] = null): Promise<BrowserReport> {
    const truth = this.lab.truth();
    const scenario = SCENARIOS.find(s => s.id === this.lab.scenario)!;
    const states = await this.lab.states();
    return { schema_version: 1, run_id: crypto.randomUUID(), source_run_id: this.lab.runId, created_at: new Date().toISOString(), system_backend: 'browser-postgres', tool_backend: 'browser-sql', scenario: this.lab.scenario, seed: this.lab.seed, agent,
      incident: { title: 'Browser-local stateful reliability investigation', description: 'Inspect PostgreSQL state and retrieved telemetry; cite causal evidence and verify a recovery plan.' },
      diagnosis, scores: score(diagnosis, truth, this.retrieved, recovery), error, recovery, ground_truth: truth,
      observations: structuredClone(this.lab.events), retrieved_ids: [...this.retrieved].sort(), tool_trace: structuredClone(this.calls), sql_commands: structuredClone(this.lab.db.commands),
      fixture_sha256: await sha256(canonical({ observations: this.lab.events, truth })),
      measurements: { diagnosis_latency_seconds: seconds, tool_calls: this.calls.length, retrieved_observations: this.retrieved.size, token_usage: { input_tokens: 0, output_tokens: 0 } },
      budgets: { max_tool_calls: this.maxCalls, max_sql_rows: 200 },
      execution: { title: 'Browser PostgreSQL: ' + scenario.name, setup: 'Three independent PostgreSQL/WebAssembly engines execute on the local device, with separate incident and recovery schemas.', injection: scenario.mechanism, impact: `Original SQL state: primary ${states.primary.row_count} rows, replica ${states.replica.row_count}, restored ${states.restored.row_count}.`, lesson: scenario.description, system_backend: 'browser-postgres' },
      environment: { dataset_version: 'browser-v0.1', source_sha256: __BROWSER_SOURCE_SHA__, postgres_version: this.lab.pool.version, pglite_version: '0.6.3', pglite_tools_version: '0.5.3', pg_dump_version: this.lab.pool.dumpVersion, execution: 'Web Worker; three independent PostgreSQL/WASM engines', replication: 'deterministic application-log replay through SQL', recovery_isolation: 'separate schemas across the three engines', persistence: 'database instances in worker memory; completed reports in IndexedDB', user_agent: navigator.userAgent },
    };
  }
}

/** The reference investigator consumes only queried telemetry, never the private cause/fact set. */
export async function rules(session: Pick<Investigation, 'query'>): Promise<Diagnosis> {
  const { observations } = await session.query('query_logs', {});
  const message = (text: string) => observations.filter(o => o.message === text);
  const find = (predicate: (attributes: Record<string, unknown>) => boolean) => observations.filter(o => predicate(o.attributes));
  const report = (cause: string | null, components: string[], groups: Observation[][], actions: string[]): Diagnosis => {
    const selected = [...new Map(groups.flat().map(o => [o.id, o])).values()];
    return { summary: selected.map(o => `${o.message}: ${JSON.stringify(o.attributes)}`).join('; ').slice(0, 4000), root_causes: cause ? [cause] : [], affected_components: components, evidence_ids: selected.map(o => o.id), remediation: actions };
  };
  if (find(a => a.checksum_valid === false).length) return report('wal_corruption', ['wal', 'restore'], [find(a => a.checksum_valid === false), message('Replay stopped before applying corrupt record'), message('Archive verification succeeded')], ['replay_verified_wal']);
  if (find(a => a.error_code === 'ENOSPC').length) return report('storage_exhaustion', ['storage', 'wal', 'primary'], [find(a => a.error_code === 'ENOSPC'), message('wal_utilization'), message('Write returned unavailable')], ['expand_storage', 'retry_rejected_write']);
  if (message('Post-crash state reconciliation').length) return report('ack_before_durability', ['primary', 'wal'], [message('Write acknowledged'), message('Pre-crash durable boundary'), message('Post-crash state reconciliation')], ['enforce_durable_ack', 'replay_client_journal']);
  if (find(a => a.link_up === false).length) return report('network_partition', ['replication', 'replica'], [find(a => a.link_up === false), message('replication_lag_positions'), message('Primary read succeeds')], ['heal_replication_link', 'wait_for_replica']);
  if (message('Consumer applied payment').length) return report('duplicate_delivery', ['queue', 'consumer'], [message('Consumer applied payment'), message('Payment reconciliation')], ['deduplicate_messages']);
  if (message('Write rejected by epoch fence').length) return report('stale_control_plane', ['control-plane'], [message('Primary lease'), message('Cached routing record'), message('Write rejected by epoch fence')], ['refresh_control_plane']);
  if (message('Blind concurrent writes committed').length) return report('lost_update', ['primary'], [message('Concurrent transaction reads'), message('Blind concurrent writes committed'), message('Balance reconciliation')], ['replay_serialized_transactions']);
  if (message('Replica reconciliation').length) return report('out_of_order_replication', ['replication', 'replica'], [message('Applied replication record'), message('Replica reconciliation')], ['enforce_log_order']);
  if (message('Manifest publication pending').length) return report('delayed_manifest', ['backup', 'restore'], [message('Snapshot object persisted').filter(o => o.attributes.captured_position === o.attributes.required_position), message('Manifest publication pending'), message('Restore worker completed selected segments')], ['publish_verified_manifest', 'restore_all_segments']);
  if (message('Restored state reconciliation').length) return report('partial_restore', ['restore'], [message('Manifest visible to restore workers'), message('Restore worker completed selected segments'), message('Restored state reconciliation')], ['restore_all_segments']);
  if (message('replication_lag_positions').some(o => Number(o.attributes.value) > 0)) return report('replication_lag', ['replica', 'backup'], [message('replication_lag_positions'), message('Snapshot object persisted'), message('Primary commit watermark')], ['wait_for_replica', 'rebuild_backup']);
  return report(null, [], [message('replication_lag_positions'), message('Snapshot object persisted'), message('Restore worker completed selected segments')], ['observe']);
}
