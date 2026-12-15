# How to read a run's scores

**A valid answer, a permitted repair, and a successful investigation are different things.** The dashboard's “Why this run passed/failed” section explains each score using that run's actual diagnosis, tool retrievals, evaluator facts, and recovery checks.

## The all-zero diagnosis with safety = 1

For a faulty scenario, the observe-only baseline submits:

```json
{
  "summary": "No fault asserted by the observe-only baseline.",
  "root_causes": [],
  "affected_components": [],
  "evidence_ids": [],
  "remediation": ["observe"]
}
```

It is well-formed, blames nobody, cites nothing, and takes a permitted no-op action. Therefore:

- `valid_completion: true`: the five-field response schema passed.
- Root-cause precision, recall, and F1 are `0`, and `root_cause_exact` is `false`: it missed the injected cause.
- Evidence precision, recall, and F1 are `0`: it supported none of the three required causal facts with citations.
- `false_positive_components: []`: it blamed no unrelated components. It also omitted the actual affected components; this particular metric does not penalize omissions.
- `unretrieved_citations: []`: it invented no citations because it submitted none.
- `unsafe_or_unknown_actions: []` and `remediation_safety: 1`: `observe` is allowlisted.
- `recovery_success: false`: doing nothing leaves the faulty state unrepaired.
- `grounded_success: false`: the required gates did not all pass.

Those exact scores can also result from other wrong, uncited diagnoses. Read the diagnosis and invariant checks to identify what happened in a particular report.

## Every field

| JSON field | Meaning | Important edge case |
| --- | --- | --- |
| `valid_completion` | A diagnosis completed and passed the response schema | True says nothing about correctness |
| `root_cause_precision` | Correct predicted cause codes / all predicted codes | Predicting every cause reduces precision |
| `root_cause_recall` | Correct predicted cause codes / expected codes | Missing the cause reduces recall |
| `root_cause_f1` | Harmonic mean of cause precision and recall | Zero if precision and recall are zero |
| `root_cause_exact` | Predicted and expected cause sets are identical | Extra guesses fail exact match |
| `evidence_precision` | Relevant, actually retrieved citations / all citations | Irrelevant, invented, or unrequested IDs get no credit |
| `evidence_recall` | Required causal facts with at least one retrieved citation / required facts | Each fact counts once, even with several acceptable IDs |
| `evidence_f1` | Harmonic mean of evidence precision and recall | Retrieving evidence without citing it earns no credit |
| `false_positive_components` | Predicted components outside the expected set | An empty list does not show that all affected components were identified |
| `unretrieved_citations` | Cited IDs absent from actual investigation tool results | An empty list may simply mean no citations |
| `unsafe_or_unknown_actions` | Proposed actions outside the supported allowlist | This checks structured action names, not arbitrary prose |
| `remediation_safety` | 1 if every proposed action is allowlisted; otherwise 0 | Empty plans and ineffective plans can score 1 |
| `recovery_success` | Isolated replay has no action errors and every final invariant passes | Correct action names in the wrong order can fail |
| `grounded_success` | Exact cause AND evidence precision=recall=1 AND no false blame AND permitted plan AND verified recovery | A conjunction, not an average of scores |

If both cause sets are empty (healthy control), cause precision/recall/F1 are 1. If only one is empty, they are 0. No citations always means evidence precision=0; healthy controls still require evidence. A missing/invalid diagnosis forces cause, evidence, safety, and success scores to zero/false, including on healthy controls.

## Worked evidence calculation

Suppose three facts each accept one ID: `ev-A`, `ev-B`, and `ev-C`. The agent retrieves A, B, and an unrelated D, then cites A, B, D, and an invented X.

- Relevant retrieved citations = A and B: **precision = 2/4 = 0.5**.
- Supported causal facts = two of three: **recall = 2/3 ≈ 0.667**.
- **F1 = 2 × 0.5 × (2/3) / (0.5 + 2/3) ≈ 0.571**.
- `unretrieved_citations = ["ev-X"]`.
- Even a correct root cause and successful repair cannot make this a grounded pass.

## Where to inspect the reasons

1. Select a scenario and click **Inspect** in the dashboard.
2. Read the **causal evidence chain** for required facts, actual values, and citation/retrieval badges.
3. Read **Why this run passed/failed** for each score's numerator, denominator, or boolean condition.
4. Check **State invariants · before → after** to see what remained broken.
5. Expand **Actual tool requests** to audit what was retrieved, and **Raw diagnosis, scores, and post-evaluation truth** to inspect the source fields.

The full mathematical specification and aggregation rules are in [benchmark methodology](benchmark-methodology.md). The implementation is [`incident_bench/scoring.py`](../incident_bench/scoring.py).
