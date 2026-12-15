import path from "node:path"
import { mkdir } from "node:fs/promises"
import { parseCases, selectCases } from "./backport-bench"

const root = path.resolve(import.meta.dir, "../../..")

export function benchmarkInputs(cases: ReturnType<typeof selectCases>, run: string) {
  return cases.map((item) => ({
    instance: `${item.repo}_${item.line_no}`,
    image: `backportbench/${item.repo}:${item.line_no}`,
    patch: path.join(run, `${item.line_no}-${item.repo}`, "agent-repo/.patches/orchestrator/backport.patch"),
  }))
}

export function benchmarkResults(
  cases: ReturnType<typeof benchmarkInputs>,
  report: {
    backport_success: string[]
    only_p2p_fail: string[]
    only_f2p_fail: string[]
    both_fail: string[]
    empty_num: number
    apply_fail_num: number
  },
) {
  return cases.map((item) => ({
    instance: item.instance,
    image: item.image,
    status: report.backport_success.includes(item.instance)
      ? "benchmark-passed"
      : report.only_p2p_fail.includes(item.instance)
        ? "p2p-failed"
        : report.only_f2p_fail.includes(item.instance)
          ? "f2p-failed"
          : report.both_fail.includes(item.instance)
            ? "both-failed"
            : "unclassified",
  }))
}

async function main(args: string[]) {
  const options = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key?.startsWith("--") || !value || value.startsWith("--") || options.has(key))
      throw new Error(`Expected --option value near ${key ?? "(end)"}`)
    if (!["--run-dir", "--bench-repo", "--from", "--count", "--input", "--python"].includes(key))
      throw new Error(`Unknown option: ${key}`)
    options.set(key, value)
  }
  if (!options.get("--run-dir") || !options.get("--bench-repo"))
    throw new Error("--run-dir and --bench-repo are required")
  const run = path.resolve(options.get("--run-dir")!)
  const evalDirectory = path.resolve(options.get("--bench-repo")!, "eval")
  if (!(await Bun.file(path.join(evalDirectory, "backport_run_evaluation.py")).exists()))
    throw new Error("--bench-repo must point to a BackportBench checkout")
  const cases = benchmarkInputs(
    selectCases(
      parseCases(
        await Bun.file(options.get("--input") ?? path.join(root, "selected_30_backportbench_sample.jsonl")).text(),
      ),
      Number(options.get("--from") ?? "1"),
      Number(options.get("--count") ?? "1"),
    ),
    run,
  )
  for (const item of cases) {
    if (!(await Bun.file(item.patch).exists()) || (await Bun.file(item.patch).size) === 0)
      throw new Error(`Missing exported implementation patch: ${item.patch}`)
  }
  const output = path.join(run, `benchmark-${new Date().toISOString().replaceAll(":", "-")}`)
  await mkdir(output, { recursive: true })
  console.log(`Benchmark results: ${output}`)
  for (const item of cases) {
    await Bun.write(path.join(output, `${item.instance}.patch`), Bun.file(item.patch))
    console.log(`${item.instance}: ${item.image}`)
  }
  await Bun.write(path.join(output, "patches.json"), JSON.stringify(cases.map((item) => item.instance)) + "\n")
  const subprocess = Bun.spawn(
    [
      options.get("--python") ?? "python3",
      "backport_run_evaluation.py",
      "--mode",
      "eval",
      "--patch_list",
      path.join(output, "patches.json"),
      "--output_path",
      output,
      "--workers",
      "1",
    ],
    {
      cwd: evalDirectory,
      stdin: "ignore",
      stdout: Bun.file(path.join(output, "evaluator.log")),
      stderr: Bun.file(path.join(output, "evaluator.stderr")),
    },
  )
  const code = await subprocess.exited
  if (code !== 0) throw new Error(`BackportBench evaluator exited ${code}; see evaluator.log and evaluator.stderr`)
  if (!(await Bun.file(path.join(output, "report.json")).exists()))
    throw new Error("BackportBench did not write report.json; see evaluator.log and evaluator.stderr")
  const raw: unknown = await Bun.file(path.join(output, "report.json")).json()
  if (
    !raw ||
    typeof raw !== "object" ||
    !("backport_success" in raw) ||
    !("only_p2p_fail" in raw) ||
    !("only_f2p_fail" in raw) ||
    !("both_fail" in raw) ||
    !("empty_num" in raw) ||
    !("apply_fail_num" in raw) ||
    ![raw.backport_success, raw.only_p2p_fail, raw.only_f2p_fail, raw.both_fail].every(
      (items) => Array.isArray(items) && items.every((item) => typeof item === "string"),
    ) ||
    typeof raw.empty_num !== "number" ||
    typeof raw.apply_fail_num !== "number"
  )
    throw new Error("Invalid BackportBench report.json; see evaluator.log and evaluator.stderr")
  // SAFETY: the upstream report fields are validated at this JSON boundary.
  const report = raw as Parameters<typeof benchmarkResults>[1]
  const results = benchmarkResults(cases, report)
  await Bun.write(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n")
  console.table(results)
  if (results.some((item) => item.status !== "benchmark-passed")) process.exitCode = 1
}

if (import.meta.main)
  await main(Bun.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
