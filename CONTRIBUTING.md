# Contributing

Use Python 3.11+ and JDK 21. The core requires no Python packages or Maven dependencies.

```bash
make test
python3 -m incident_bench benchmark --agent rules --seeds 7,19,41
```

For browser changes, use Node.js 22.12+, `npm ci --prefix browser`, `npm run build --prefix browser`, and `npm test --prefix browser` after installing Playwright Chromium. Browser reports must also pass `python3 -m incident_bench rescore browser/test-results`. See [the browser architecture](docs/browser-lab.md) for execution boundaries and offline behavior.

## Add a scenario

1. Add a fault schedule in `Lab.java` that changes component state or persisted bytes. The initial state must violate a defined invariant. Merely emitting an error message is not a fault.
2. Add the scenario ID to `Lab.SCENARIOS` and its cause code to `contracts.py` if needed.
3. Emit observations from the relevant state transitions. Define three or more private causal facts with acceptable observation IDs, including measurements that distinguish the fault from adjacent families.
4. Define the affected components precisely. Keep scenario names, truth labels, and acceptance criteria out of the incident description and diagnostic API.
5. Implement bounded recovery actions and state invariants. Test wrong order, incomplete repair, and preservation of unrelated acknowledged data.
6. Add it to the catalog, consistency documentation, and integration coverage. Version the dataset when scenario semantics change.
7. Update the fixture-aware rules baseline only as a plumbing/reference baseline. Do not mistake adding a rule for demonstrating agent reasoning.

## Add an investigator

Implement the interface in `examples/custom_investigator.py`. Use only the provided `ToolSession` for evidence retrieval. Declare model/backend versions, configuration, budgets, and any external knowledge. Never read the lab data directory or evaluator credentials. New provider adapters should have protocol/usage/budget tests and at least one recorded real run before advertising verified model compatibility.

## Publish a benchmark

- Use a new output directory for each experimental configuration.
- Include all scenario/seed attempts, incomplete reports, and setup failures.
- Record commands, model identity, environment, and relevant limitations alongside artifacts.
- Run `incident-bench rescore <directory>` before publishing.
- Separate fixture-aware baselines, model measurements, and container/integration checks.
- Compare deterministic scores, fixture hashes, and recovery outcomes; wall times and run IDs naturally vary.

Keep core dependencies small, use the existing style, and include invariant-level tests for stateful changes. Open a design discussion before adding a production remediation backend or changing the headline scoring definition.

By contributing, you agree that your contribution is licensed under the repository's MIT license.
