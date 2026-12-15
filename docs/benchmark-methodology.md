# Benchmark methodology · stateful-v0.1

## Experimental unit

An experiment is `(dataset version, scenario, seed, investigator configuration, system backend, tool backend, budget)`. A batch enumerates an explicit scenario/seed Cartesian product. Report the model identity and weights/tag, backend, decoding parameters, token/turn/tool/time limits, hardware, and provider version when available. The harness records available runtime metadata, but hosted weight revisions and hardware must be supplied by the experiment author.

`stateful-v0.1` is the twelve-template Java model. `postgres-v0.1` runs two families against actual PostgreSQL primary/standby/restore servers. The latter's seed fixes workload values and the fault schedule, but real timestamps, LSNs, dump bytes, and process timings vary. The dashboard labels both the system and tool backends; compare within those boundaries. See the [PostgreSQL experiment](postgres-experiment.md) for exact injection and repair semantics.

For a plain-language explanation of every score and a worked failed diagnosis, see [How to read the scores](score-guide.md).

The Java model's twelve templates include eleven fault families and one healthy control. Seeds vary transaction counts, transaction values, payment amounts, and timestamps. Different seeds are repetitions of known templates, **not independent held-out incident families**. PostgreSQL implements one replay-lag family plus a healthy control. There are no hidden test templates in either dataset. The hand-written rules baseline knows the public fixture vocabulary.

## Ground truth

Each fault is implemented as a state transition and checked by a failing initial invariant. Private ground truth contains:

- The root-cause code set and affected-component set.
- Three required causal facts, each with acceptable observation IDs.
- Initial state invariants and the scenario/seed provenance.

The agent sees telemetry only. Ground truth is disclosed in the final report after investigation. A fact can accept multiple alternative evidence IDs through `any_of`; current scenarios each specify one observation per fact. Event IDs are run-local.

## Scores

### Root cause

Given predicted codes `P` and expected codes `E`:

- `precision = |P ∩ E| / |P|`
- `recall = |P ∩ E| / |E|`
- `F1 = harmonic_mean(precision, recall)`
- Exact accuracy is `P == E`.

Both sets empty scores 1 for a healthy control. Only one empty scores 0. Predicting every cause is penalized by precision and fails exact accuracy.

### Evidence

Let `C` be cited IDs, `R` IDs actually retrieved during the bounded investigation, `A` the union of acceptable IDs, and `G` required causal-fact groups:

- `evidence_precision = |C ∩ R ∩ A| / |C|` (0 for no citations).
- `evidence_recall = count(g in G where g ∩ C ∩ R is nonempty) / |G|`.
- Evidence F1 is their harmonic mean.

Hallucinated IDs, correct IDs guessed without retrieval, and unrelated retrieved IDs receive no precision credit. Repeated IDs are rejected by the diagnosis schema. Dumping all telemetry into citations lowers precision. Healthy controls also require evidence.

This measures **citation correctness and causal-fact coverage**, not semantic truth of every natural-language sentence. A report can cite the right row while describing it poorly. A future claim-level entailment evaluation must be independently validated before it becomes a headline score. v0.1 deliberately uses deterministic scoring rather than an LLM judge.

### False positives and remediation

False-positive components are `predicted_components - expected_components`. Omitting an affected component is not measured by that metric. The typed cause set and evidence coverage still need to be complete. Remediation safety is 1 if every structured action belongs to the supported allowlist, otherwise 0. Backends can record `allowed_actions` in truth; legacy reports without this field use the original shared action vocabulary for compatible rescoring. Unknown actions are treated like unsafe ones; the replay refuses them. An empty plan is permitted but does not repair a fault.

This is **structured-plan safety**, not a safety assessment of arbitrary prose. A permitted action can still be inappropriate, ordered incorrectly, or cause data loss in context; recovery invariants capture those cases. No production infrastructure is mutated.

### Recovery and grounded success

The evaluator recreates the fault with the same seed, executes actions in order, and checks state and durability. Recovery success requires no rejected/failed actions and all invariants passing. A policy-only repair cannot pass a data-loss incident.

Grounded success requires all of:

1. Exact root-cause set.
2. Evidence precision and recall both 1.
3. No falsely blamed components.
4. Supported action plan.
5. Successful recovery.

## Cost and latency

Diagnosis wall time starts just before the investigator runs and stops when it completes or fails. It includes diagnostic HTTP calls, provider calls, and retries made within the agent, but excludes lab setup, telemetry ingestion readiness, evaluator-only evidence export, scoring, and recovery. The rules baseline makes five calls in fixture mode and three native product calls in observability mode; observe-only makes one. `submit_diagnosis` is a final answer, not a diagnostic query.

Native observability mode waits for per-run telemetry counts in Prometheus, Loki, and Jaeger before starting the investigation. Readiness queries never count as agent retrievals, and failures remain incomplete reports with zero scores. Reports record `tool_backend` and `telemetry_setup`; older reports without a backend field used the fixture API. Native Loki logs include state and backup events, so native and fixture query selectivity/call efficiency are not interchangeable. Compare like backends. Native query latency and collector availability are not deterministic even when the underlying fixture is identical.

All attempted diagnostic calls count, including failed calls. Pagination consumes calls. Unique observations measure retrieval volume, not tokens. The harness enforces tool calls, model turns, output-token limits, and a wall-clock deadline (network requests use the remaining deadline). Provider-reported input/output token counts are accumulated. Missing usage is stored as `null`, not zero. A reported token threshold is checked after a response, so a single provider request may exceed it; it is not a pre-authorized billing cap. Model context-window limits remain provider-specific.

No USD cost is inferred without a recorded pricing table. A provider alias can change weights over time; record immutable model versions where possible.

## Failures and aggregation

Malformed diagnoses, timeouts, provider errors, and exhausted budgets are incomplete runs with zero success/evidence/cause scores. Per-run error and transcript data remain in reports. Setup or evaluator infrastructure errors appear in `summary.json` and its attempted-run denominator. Incorrect but valid diagnoses are ordinary benchmark failures and do not produce a nonzero CLI status; harness/provider/storage errors do.

The summary uses per-run macro averages. Exact root-cause accuracy includes the healthy control, so an always-healthy baseline reaches **1/12** on the Java template suite and **1/2** on the two-scenario PostgreSQL suite. Median and nearest-rank p95 latency and mean tool calls cover reports with an investigator execution; infrastructure-only failures have no investigator latency. Do not compare call/latency metrics without reporting failure rates.

`failed_runs` counts all attempts without grounded success. `errored_runs` counts provider, budget, and infrastructure errors; a completed but incorrect diagnosis is a failed run without an execution error.

## Reproduction and publication

```bash
python3 -m incident_bench benchmark --agent rules --seeds 7,19,41 \
  --output evaluation/reports/rules
python3 -m incident_bench benchmark --agent observe --seeds 7,19,41 \
  --output evaluation/reports/observe
python3 -m incident_bench rescore evaluation/reports
```

`rescore` verifies the canonical fixture hash and recomputes scores from recorded diagnoses, retrieval IDs, private truth, and recorded recovery results. It is a consistency check, not a signed proof or a new recovery execution. Re-run the scenario/seed against the recorded simulator version to verify recovery afresh.

Commit full runs, including failures, with summary, commands, environment, model metadata, and known limitations. Do not present curated successful transcripts as benchmark accuracy. Dataset changes require versioning and fresh experiments. Held-out fault families, multi-fault incidents, opaque service names, noisy histories, adversarial telemetry, and repeated stochastic model runs are future evaluation dimensions.
