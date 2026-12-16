#!/usr/bin/env python3
"""Run the prompts in commands.md in fresh standalone Orchestrator sessions."""

import argparse
import os
import re
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("instances", nargs="*", help="Instance IDs to run (default: all)")
    args = parser.parse_args()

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

    artifacts = root.parent / "artifacts"
    logs_root = artifacts / "backport-logs"
    logs_root.mkdir(parents=True, exist_ok=True)
    logs = Path(tempfile.mkdtemp(prefix="batch-", dir=logs_root))
    env = {**os.environ, "TMPDIR": str(artifacts)}
    print(f"Logs: {logs}", flush=True)
    print(f"Backport artifacts: {artifacts / 'opencode' / 'backport'}", flush=True)

    failed = []
    for index, name in enumerate(selected, start=1):
        log = logs / f"{index:02d}-{name}.log"
        print(f"[{index}/{len(selected)}] {name} → {log}", flush=True)
        with log.open("w", encoding="utf-8") as output:
            result = subprocess.run(
                [
                    "bun", "run", "dev", "run", "--standalone",
                    "--agent", "orchestrator", "--title", name, prompts[name],
                ],
                cwd=root,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        if result.returncode:
            failed.append(name)
            print(f"{name}: CLI exited with code {result.returncode}", flush=True)

    print("Check each log for the final backport validation result.", flush=True)
    if failed:
        print(f"Nonzero CLI exits: {', '.join(failed)}", flush=True)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
