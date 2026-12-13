"""CI assertions over real experimental outcomes, not only successful process exits."""
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
rules = json.loads((root / "rules/summary.json").read_text())
observe = json.loads((root / "observe/summary.json").read_text())
assert rules["attempted_runs"] == 36, rules["attempted_runs"]
assert rules["grounded_success_rate"] == 1, rules["grounded_success_rate"]
assert rules["failed_runs"] == 0, rules["failed_runs"]
assert observe["attempted_runs"] == 36, observe["attempted_runs"]
assert observe["grounded_success_rate"] == 0, observe["grounded_success_rate"]
assert observe["root_cause_accuracy"] == 1 / 12, observe["root_cause_accuracy"]
assert observe["recovery_success_rate"] == 1 / 12, observe["recovery_success_rate"]
assert observe["failed_runs"] == 36, observe["failed_runs"]
assert rules["errored_runs"] == observe["errored_runs"] == 0
print("Baseline invariants verified: 36 grounded passes, 36 evidence-negative failures.")
