export type Target = 'primary' | 'replica' | 'restored';
export type Kind = 'log' | 'metric' | 'trace' | 'database' | 'backup' | 'deployment' | 'history';
export interface Observation {
  id: string; kind: Kind; component: string; timestamp: string; message: string;
  attributes: Record<string, unknown>;
}
export interface Entry { position: number; key: string; value: number; payload: string; checksum: string; forced: boolean }
export interface Account { id: string; balance: number }
export interface DatabaseState {
  rows: Account[]; row_count: number; balance_sum: number; fingerprint: string;
  position: number; durable_position: number; instance: Target;
}
export interface Diagnosis {
  summary: string; root_causes: string[]; affected_components: string[]; evidence_ids: string[]; remediation: string[];
}
export interface GroundTruth {
  root_causes: string[]; affected_components: string[];
  evidence_groups: { fact: string; any_of: string[] }[];
  initial_invariants: Record<string, boolean>; scenario: string; seed: number;
}
export interface Recovery {
  success: boolean; invariants: Record<string, boolean>; applied_actions: string[]; errors: string[];
  initial_invariants: Record<string, boolean>; final_state: Record<Target, DatabaseState>;
  isolation: string; original_unchanged: boolean; commands: SqlCommand[];
}
export interface SqlCommand { target: Target; sql: string; parameters: unknown[]; elapsed_ms: number; error?: string }
export interface ToolCall {
  tool: string; arguments: Record<string, unknown>; latency_ms: number;
  observation_ids: string[]; result?: unknown; error?: string;
}
export interface Snapshot {
  position: number; sql: string; sha256: string; bytes: number;
  segments: { content: string; checksum: string }[];
}
export interface LabView {
  run_id: string; scenario: string; seed: number; phase: number; complete: boolean;
  steps: { title: string; detail: string }[];
  states: Record<Target, DatabaseState>; observation_count: number;
  link_up: boolean; replay_paused: boolean; backup: { position: number; required: number; published: number; bytes: number; sha256: string } | null;
  metrics: Observation[]; tool_calls: number; retrieved_ids: string[];
  initial_invariants: Record<string, boolean> | null;
}
export interface Scenario {
  id: string; name: string; category: string; description: string; mechanism: string;
}
export type Scores = Record<string, number | boolean | string[]>;
export interface BrowserReport {
  schema_version: number; run_id: string; created_at: string; system_backend: string; tool_backend: string;
  source_run_id: string;
  scenario: string; seed: number; agent: string; incident: Record<string, string>;
  diagnosis: Diagnosis | null; scores: Scores; error: null | { type: string; message: string };
  recovery: Recovery | null; ground_truth: GroundTruth; observations: Observation[];
  retrieved_ids: string[]; tool_trace: ToolCall[]; sql_commands: SqlCommand[];
  fixture_sha256: string; measurements: { diagnosis_latency_seconds: number; tool_calls: number; retrieved_observations: number; token_usage: { input_tokens: number; output_tokens: number } };
  environment: Record<string, unknown>; budgets: Record<string, number>;
  execution: Record<string, unknown>;
}
