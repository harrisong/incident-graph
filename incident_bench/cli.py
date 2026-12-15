import argparse
from contextlib import nullcontext
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys

from .agents import ObserveAgent, RulesAgent
from .client import EvaluatorClient
from .contracts import Diagnosis
from .dashboard import export_dashboard, load_reports, serve
from .evaluation import canonical_hash, provenance, run_one, summarize
from .providers import ModelAgent, ModelConfig
from .observability import ObservabilityConfig
from .postgres_lab import PostgresLab
from .runtime import local_lab
from .scoring import score
from .storage import index_postgres, write_json


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be positive")
    return number


def seed_value(value: str) -> int:
    number = int(value)
    if not -(2 ** 63) <= number < 2 ** 63:
        raise argparse.ArgumentTypeError("seed must fit a signed 64-bit integer")
    return number


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(prog="incident-bench", description="Evidence-grounded distributed systems incident benchmark")
    sub = result.add_subparsers(dest="command", required=True)
    for name in ("run", "benchmark", "scenarios"):
        command = sub.add_parser(name)
        command.add_argument("--lab-url", default=os.getenv("LAB_URL"), help="Use an existing lab; requires LAB_ADMIN_TOKEN")
        command.add_argument("--system-backend", choices=("java", "postgres"), default="java", help="Modeled Java components or real containerized PostgreSQL replication/backup")
        if name == "scenarios":
            continue
        command.add_argument("--agent", choices=("rules", "observe", "ollama", "openai"), default="rules")
        command.add_argument("--tool-backend", choices=("fixture", "observability"), default="fixture",
                             help="Immutable lab API, or real PromQL / LogQL / Jaeger queries")
        command.add_argument("--prometheus-url", default=os.getenv("PROMETHEUS_URL", "http://localhost:9090"))
        command.add_argument("--loki-url", default=os.getenv("LOKI_URL", "http://localhost:3100"))
        command.add_argument("--jaeger-url", default=os.getenv("JAEGER_URL", "http://localhost:16686"))
        command.add_argument("--telemetry-timeout", type=positive, default=30, help="Ingestion readiness deadline, outside diagnosis budget")
        command.add_argument("--model", default=os.getenv("MODEL_NAME"))
        command.add_argument("--base-url", default=os.getenv("MODEL_BASE_URL"), help="Ollama root URL or OpenAI-compatible /v1 URL")
        command.add_argument("--max-calls", type=positive, default=20)
        command.add_argument("--max-seconds", type=positive, default=120)
        command.add_argument("--max-steps", type=positive, default=12)
        command.add_argument("--max-tokens", type=positive, default=16000)
        command.add_argument("--output", type=Path, default=Path(".incident-bench/reports"))
        command.add_argument("--postgres", action="store_true", help="Also index reports using DATABASE_URL")
        if name == "run":
            command.add_argument("scenario")
            command.add_argument("--seed", type=seed_value, default=7)
        else:
            command.add_argument("--scenarios", default="all", help="Comma-separated scenario IDs or all")
            command.add_argument("--seeds", default="7,19,41")
    dashboard = sub.add_parser("serve", help="Serve the read-only results API and dashboard")
    dashboard.add_argument("--reports", type=Path, default=Path(".incident-bench/reports"))
    dashboard.add_argument("--host", default="127.0.0.1")
    dashboard.add_argument("--port", type=int, default=8080)
    publish = sub.add_parser("export", help="Export a standalone static results dashboard")
    publish.add_argument("--reports", type=Path, default=Path("evaluation/reports"))
    publish.add_argument("--output", type=Path, default=Path("build/site"))
    rescore = sub.add_parser("rescore", help="Verify artifact hashes and re-evaluate saved scores without a model")
    rescore.add_argument("path", type=Path)
    return result


def agent_factory(args):
    if args.agent == "rules":
        return RulesAgent()
    if args.agent == "observe":
        return ObserveAgent()
    if not args.model:
        raise ValueError("--model (or MODEL_NAME) is required for model agents")
    base_url = args.base_url or ("http://localhost:11434" if args.agent == "ollama" else "https://api.openai.com/v1")
    return ModelAgent(ModelConfig(args.agent, args.model, base_url,
                                  os.getenv("MODEL_API_KEY", os.getenv("OPENAI_API_KEY", "")),
                                  max_steps=args.max_steps, max_tokens=args.max_tokens))


def execute(args) -> int:
    if args.command == "export":
        count = export_dashboard(args.reports, args.output)
        print(f"Exported {count} complete reports and dashboard to {args.output.resolve()}")
        return 0
    if args.command == "serve":
        serve(args.reports, args.host, args.port)
        return 0
    if args.command == "rescore":
        reports = load_reports(args.path) if args.path.is_dir() else [json.loads(args.path.read_text())]
        if not reports:
            raise ValueError("No run reports found")
        mismatches = []
        for report in reports:
            expected_hash = canonical_hash({"observations": report["observations"], "truth": report["ground_truth"]})
            diagnosis = Diagnosis.parse(report["diagnosis"]) if report["diagnosis"] else None
            recomputed = score(diagnosis, report["ground_truth"], set(report["retrieved_ids"]), report["recovery"])
            if expected_hash != report["fixture_sha256"] or recomputed != report["scores"]:
                mismatches.append(report["run_id"])
        print(json.dumps({"verified_reports": len(reports), "mismatches": mismatches}, indent=2))
        return int(bool(mismatches))

    if args.system_backend == "postgres":
        if args.lab_url:
            raise ValueError("The PostgreSQL backend owns its isolated Compose project; omit --lab-url / LAB_URL")
        if getattr(args, "tool_backend", "fixture") != "fixture":
            raise ValueError("The PostgreSQL backend uses psql/pg_dump tools automatically; omit --tool-backend")
        context = PostgresLab()
    elif args.lab_url:
        token = os.getenv("LAB_ADMIN_TOKEN", "")
        if not token:
            raise ValueError("LAB_ADMIN_TOKEN is required with --lab-url")
        context = nullcontext(EvaluatorClient(args.lab_url, token))
    else:
        context = local_lab()
    if args.command != "scenarios":
        agent_factory(args)  # Validate model settings before starting a batch.
        observability = (ObservabilityConfig(args.prometheus_url, args.loki_url, args.jaeger_url, args.telemetry_timeout)
                         if args.tool_backend == "observability" else None)
        if args.postgres and not os.getenv("DATABASE_URL"):
            raise ValueError("DATABASE_URL is required with --postgres")
    with context as client:
        available = client.scenarios()
        if args.command == "scenarios":
            print("\n".join(available))
            return 0
        scenarios = [args.scenario] if args.command == "run" else (available if args.scenarios == "all" else args.scenarios.split(","))
        if set(scenarios) - set(available):
            raise ValueError("Unknown scenario(s): " + ", ".join(sorted(set(scenarios) - set(available))))
        seeds = [args.seed] if args.command == "run" else [seed_value(x) for x in args.seeds.split(",")]
        environment = provenance(client)
        reports, failures = [], []
        indexing_failed = False
        for scenario in scenarios:
            for seed in seeds:
                try:
                    report = run_one(client, scenario, seed, agent_factory(args), output=args.output,
                                     max_calls=args.max_calls, max_seconds=args.max_seconds, environment=environment,
                                     observability=observability)
                    reports.append(report)
                except Exception as error:
                    failure = {"scenario": scenario, "seed": seed, "agent": args.agent,
                               "error": {"type": type(error).__name__, "message": str(error)[:1000]}}
                    failures.append(failure)
                    print(f"ERROR {scenario} seed={seed}: {error}", file=sys.stderr)
                    continue
                scores = report["scores"]
                print(f"{'PASS' if scores['grounded_success'] else 'FAIL'} {scenario:26} seed={seed:<5} "
                      f"cause={scores['root_cause_f1']:.2f} evidence={scores['evidence_f1']:.2f} "
                      f"recovery={scores['recovery_success']} calls={report['measurements']['tool_calls']}")
                if args.postgres:
                    try:
                        index_postgres(report, os.environ["DATABASE_URL"])
                    except Exception as error:
                        indexing_failed = True
                        print(f"Report saved; PostgreSQL indexing failed ({type(error).__name__})", file=sys.stderr)
        summary = summarize(reports, failures)
        summary["created_at"] = datetime.now(timezone.utc).isoformat()
        summary["environment"] = environment
        write_json(args.output / "summary.json", summary)
        print(f"\n{summary['attempted_runs']} runs · grounded success {summary['grounded_success_rate']:.1%} · "
              f"root-cause accuracy {summary['root_cause_accuracy']:.1%}")
        print(f"Reports: {args.output.resolve()}")
        # Incorrect diagnoses are benchmark data, not harness errors. Provider/infrastructure errors are nonzero.
        return int(bool(failures) or any(r["error"] for r in reports) or indexing_failed)


def main() -> None:
    try:
        sys.exit(execute(parser().parse_args()))
    except (ValueError, RuntimeError, OSError, argparse.ArgumentTypeError) as error:
        print(f"incident-bench: {error}", file=sys.stderr)
        sys.exit(2)
    except KeyboardInterrupt:
        sys.exit(130)
