#!/usr/bin/env python3
"""Run the prompts in commands.md in fresh standalone Orchestrator sessions."""

import argparse
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--model",
        default="openai/gpt-6.2-sol",
        help="Model ID or 5.6-luna (default: %(default)s)",
    )
    parser.add_argument("instances", nargs="*", help="Instance IDs to run (default: all)")
    args = parser.parse_args()
    model = "openai/gpt-5.6-luna" if args.model == "5.6-luna" else args.model

    root = Path(__file__).resolve().parent
    prompts_file = root / "commands.md"
    entries = re.findall(
        r"^## ([\w.-]+)\n\n```text\n(.*?)\n```$",
        prompts_file.read_text(encoding="utf-8"),
        re.MULTILINE | re.DOTALL,
    )
    prompts = dict(entries)
    if not entries or len(entries) != len(prompts):
        parser.error(f"Expected prompts with unique instance IDs in {prompts_file}")

    selected = args.instances or list(prompts)
    unknown = [name for name in selected if name not in prompts]
    if unknown:
        parser.error(f"Unknown instance IDs: {', '.join(unknown)}")

    env = os.environ.copy()
    bun = shutil.which("bun")
    if bun is None:
        bun_dir = Path(env.get("BUN_INSTALL") or Path.home() / ".bun").expanduser().resolve() / "bin"
        bun = shutil.which("bun", path=str(bun_dir))
        if bun is None:
            parser.error("Bun was not found. Install Bun or add its bin directory to PATH.")
        env["PATH"] = os.pathsep.join([str(bun_dir), env.get("PATH", os.defpath)])

    artifacts = (root.parent / "artifacts").resolve()
    logs_root = artifacts / "backport-logs"
    logs_root.mkdir(parents=True, exist_ok=True)
    logs = Path(tempfile.mkdtemp(prefix="batch-", dir=logs_root))
    runs = artifacts / "backport-runs" / logs.name
    runs.mkdir(parents=True)
    print(f"Model: {model}", flush=True)
    print(f"Logs: {logs}", flush=True)
    print(f"Backport artifacts: {runs}", flush=True)

    failed = []
    for index, name in enumerate(selected, start=1):
        log = logs / f"{index:02d}-{name}.log"
        case = runs / log.stem
        case.mkdir()
        print(f"[{index}/{len(selected)}] {name} → {log}", flush=True)
        with log.open("w", encoding="utf-8") as output:
            result = subprocess.run(
                [
                    bun, "run", "dev", "run", "--standalone",
                    "--agent", "orchestrator", "--model", model, "--title", name, prompts[name],
                ],
                cwd=root,
                env={**env, "TMPDIR": str(case)},
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        # Clean only this process's checkouts, after its standalone server exits.
        # Keep artifact paths unchanged so state, logs, and reports still agree.
        for run in (case / "opencode" / "backport").glob("*/*"):
            if not run.is_dir() or run.resolve() != run:
                continue
            checkouts = [run / "repository", run / ".workspace"]
            checkouts.extend(run.glob("validation/*/checkout"))
            for checkout in checkouts:
                if checkout.is_dir() and checkout.resolve() == checkout:
                    shutil.rmtree(checkout)
        if result.returncode:
            failed.append(name)
            print(f"{name}: CLI exited with code {result.returncode}", flush=True)

    print("Check each log for the final backport validation result.", flush=True)
    if failed:
        print(f"Nonzero CLI exits: {', '.join(failed)}", flush=True)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
