import path from "node:path"
import { createHash } from "node:crypto"

export type Case = {
  line_no: number
  ecosystem: string
  repo: string
  source_commit: string
  target_commit: string
}

type Repository = {
  url: string
  verify?: string[] | "agent"
  verifyDirectory?: string
}

const root = path.resolve(import.meta.dir, "../../..")
const defaults = {
  input: path.join(root, "selected_30_backportbench_sample.jsonl"),
  out: "/tmp/opencode/backport-bench",
  cache: "/tmp/opencode/backport-bench-cache",
}

/** Parse benchmark rows once; target_commit is the gold answer, not an agent input. */
export function parseCases(text: string): Case[] {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      const value: unknown = JSON.parse(line)
      if (
        !value ||
        typeof value !== "object" ||
        !("line_no" in value) ||
        !("ecosystem" in value) ||
        !("repo" in value) ||
        !("source_commit" in value) ||
        !("target_commit" in value) ||
        typeof value.line_no !== "number" ||
        typeof value.ecosystem !== "string" ||
        typeof value.repo !== "string" ||
        typeof value.source_commit !== "string" ||
        typeof value.target_commit !== "string" ||
        !/^[0-9a-f]{40}$/i.test(value.source_commit) ||
        !/^[0-9a-f]{40}$/i.test(value.target_commit)
      )
        throw new Error(`Invalid benchmark case on line ${index + 1}`)
      return {
        line_no: value.line_no,
        ecosystem: value.ecosystem,
        repo: value.repo,
        source_commit: value.source_commit,
        target_commit: value.target_commit,
      }
    })
}

/** --from is a 1-based position among Maven rows, not a JSONL line number. */
export function selectCases(cases: Case[], from: number, count: number) {
  if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(count) || count < 1)
    throw new Error("--from and --count must be positive integers")
  const java = cases.filter((item) => item.ecosystem === "maven")
  if (from + count - 1 > java.length)
    throw new Error(`Requested Maven cases ${from}–${from + count - 1}, but only ${java.length} are available`)
  return java.slice(from - 1, from - 1 + count)
}

async function main(args: string[]) {
  const options = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key?.startsWith("--") || !value || value.startsWith("--") || options.has(key))
      throw new Error(`Expected --option value near ${key ?? "(end)"}`)
    if (
      !["--input", "--repos", "--out", "--cache", "--from", "--count", "--mode", "--model", "--case-dir"].includes(key)
    )
      throw new Error(`Unknown option: ${key}`)
    options.set(key, value)
  }
  const mode = options.get("--mode") ?? "list"
  if (mode !== "list" && mode !== "run" && mode !== "recheck") throw new Error("--mode must be list, run, or recheck")
  const cases = selectCases(
    parseCases(await Bun.file(options.get("--input") ?? defaults.input).text()),
    Number(options.get("--from") ?? "1"),
    Number(options.get("--count") ?? "10"),
  )
  if (mode === "list") {
    console.table(
      cases.map((item, index) => ({
        position: Number(options.get("--from") ?? "1") + index,
        id: item.line_no,
        repository: item.repo,
      })),
    )
    return
  }
  const repositories = await readRepositories(options.get("--repos"))
  const missing = cases.filter((item) => !repositories[String(item.line_no)] && !repositories[item.repo])
  if (missing.length) throw new Error(`Missing repository mappings: ${missing.map((item) => item.repo).join(", ")}`)
  const cache = path.resolve(options.get("--cache") ?? defaults.cache)
  await Bun.$`git --version`.quiet()
  if (mode === "recheck") {
    if (cases.length !== 1 || !options.get("--case-dir"))
      throw new Error("Recheck requires --count 1 and --case-dir <existing-case-directory>")
    const item = cases[0]!
    const repository = repositories[String(item.line_no)] ?? repositories[item.repo]!
    const directory = path.resolve(options.get("--case-dir")!)
    if (path.basename(directory) !== `${item.line_no}-${item.repo}`)
      throw new Error("Case directory does not match --from")
    const logs = path.join(directory, `recheck-${new Date().toISOString().replaceAll(":", "-")}`)
    await Bun.$`mkdir -p ${logs}`.quiet()
    console.log(`Recheck: ${logs}`)
    const cached = cachedRepository(cache, item, repository)
    const parent = (await git(cached, ["rev-list", "--parents", "-n", "1", item.target_commit])).trim().split(" ")
    if (parent.length !== 2) throw new Error("Gold commit needs exactly one parent")
    const checked = await verifyPatch({
      isolated: path.join(directory, "source.git"),
      cached,
      targetBefore: parent[1]!,
      gold: item.target_commit,
      patch: path.join(directory, "agent-repo/.patches/orchestrator/backport.patch"),
      evaluation: path.join(logs, "evaluation"),
      verify: repository.verify ?? "agent",
      verifyDirectory: repository.verifyDirectory,
      logs,
      agent: path.join(directory, "agent-repo"),
    }).then(
      (goldExactTree) => ({ status: "verified", goldExactTree }),
      (error: unknown) => ({ status: "failed", reason: error instanceof Error ? error.message : String(error) }),
    )
    await Bun.write(path.join(logs, "result.json"), JSON.stringify(checked, null, 2) + "\n")
    console.log(`${checked.status}${"reason" in checked ? `: ${checked.reason}` : ""}`)
    if (checked.status !== "verified") process.exitCode = 1
    return
  }
  const out = path.resolve(options.get("--out") ?? defaults.out, `run-${new Date().toISOString().replaceAll(":", "-")}`)
  await Bun.$`bun --version`.quiet()
  await Bun.$`mkdir -p ${out} ${cache}`.quiet()
  console.log(`Results: ${out}`)
  const results = []
  for (const item of cases) {
    const directory = path.join(out, `${item.line_no}-${item.repo}`)
    const repository = repositories[String(item.line_no)] ?? repositories[item.repo]!
    await Bun.$`mkdir -p ${directory}`.quiet()
    console.log(`Case ${item.line_no} (${item.repo})`)
    const result = await runCase(item, repository, directory, cache, options.get("--model"))
    results.push(result)
    await Bun.write(path.join(directory, "result.json"), JSON.stringify(result, null, 2) + "\n")
    console.log(`  ${result.status}${result.reason ? `: ${result.reason}` : ""}`)
  }
  await Bun.write(path.join(out, "summary.json"), JSON.stringify(results, null, 2) + "\n")
  if (results.some((result) => result.status !== "verified")) process.exitCode = 1
}

async function readRepositories(file: string | undefined): Promise<Record<string, Repository>> {
  if (!file) throw new Error("--repos is required in run mode (see script/backport-bench-repos.example.json)")
  const value: unknown = await Bun.file(file).json()
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Repository map must be an object")
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        !("url" in entry) ||
        typeof entry.url !== "string" ||
        !("verify" in entry
          ? entry.verify === "agent" ||
            (Array.isArray(entry.verify) &&
              entry.verify.every((arg: unknown) => typeof arg === "string") &&
              entry.verify.length > 0)
          : true) ||
        !("verifyDirectory" in entry ? typeof entry.verifyDirectory === "string" : true)
      )
        throw new Error(`Invalid repository mapping: ${name}`)
      // SAFETY: all Repository fields were checked above at the JSON boundary.
      return [name, entry as Repository]
    }),
  )
}

async function runCase(item: Case, repository: Repository, directory: string, cache: string, model?: string) {
  const cached = cachedRepository(cache, item, repository)
  const isolated = path.join(directory, "source.git")
  const agent = path.join(directory, "agent-repo")
  const evaluation = path.join(directory, "evaluation")
  const patch = path.join(agent, ".patches/orchestrator/backport.patch")
  const report = { id: item.line_no, repo: item.repo, status: "failed", reason: "", patch, goldExactTree: false }
  try {
    if (!(await Bun.file(path.join(cached, "HEAD")).exists()))
      await git(cache, ["clone", "--bare", "--no-tags", repository.url, cached])
    const targetBefore = await createAgentRepository({
      cached,
      isolated,
      agent,
      source: item.source_commit,
      gold: item.target_commit,
    })
    const prompt =
      `Backport source-after commit ${item.source_commit} to target-before commit ${targetBefore} in repository ${agent}. ` +
      "This is a noninteractive benchmark. Probe the original patch first, use existing relevant tests if present, " +
      "otherwise generate regression tests. Coordinate the environment and adaptation workers as needed. " +
      "Validate source and target and export the final implementation patch. Do not commit or push. " +
      "Do not ask questions; report a concrete blocker if required inputs cannot be inferred."
    // Standalone re-executes the CLI from this directory without its parent's --preload flag.
    await Bun.write(
      path.join(directory, "bunfig.toml"),
      `preload = [${JSON.stringify(path.join(root, "packages/cli/node_modules/@opentui/solid/scripts/preload.js"))}]\n`,
    )
    const cli = [
      "bun",
      path.join(root, "packages/cli/src/index.ts"),
      "run",
      "--standalone",
      "--agent",
      "orchestrator",
      "--format",
      "json",
      "--archived",
      "--auto",
      ...(model ? ["--model", model] : []),
      prompt,
    ]
    const run = await command(
      cli,
      directory,
      60 * 60_000,
      path.join(directory, "agent.jsonl"),
      path.join(directory, "agent.stderr"),
    )
    if (run.code !== 0) throw new Error(`Orchestrator exited ${run.code}; see agent.jsonl and agent.stderr`)
    if (!(await Bun.file(patch).exists())) throw new Error("Orchestrator did not export a validated backport patch")
    if ((await Bun.file(patch).size) === 0) throw new Error("Orchestrator exported an empty patch")
    report.goldExactTree = await verifyPatch({
      isolated,
      cached,
      targetBefore,
      gold: item.target_commit,
      patch,
      evaluation,
      verify: repository.verify ?? "agent",
      verifyDirectory: repository.verifyDirectory,
      logs: directory,
      agent,
    })
    report.status = "verified"
  } catch (error) {
    report.reason = error instanceof Error ? error.message : String(error)
  }
  return report
}

function cachedRepository(cache: string, item: Case, repository: Repository) {
  return path.join(cache, `${item.repo}-${createHash("sha256").update(repository.url).digest("hex").slice(0, 12)}.git`)
}

/** Expose only the source and target-before histories to the agent, not the benchmark answer. */
export async function createAgentRepository(input: {
  cached: string
  isolated: string
  agent: string
  source: string
  gold: string
}) {
  const parent = (await git(input.cached, ["rev-list", "--parents", "-n", "1", input.gold])).trim().split(" ")
  if (parent.length !== 2) throw new Error("Gold commit needs exactly one parent (target before the fix)")
  const targetBefore = parent[1]!
  // Fetch by object ID into a fresh bare repo: do not transfer gold refs to the agent.
  await git(path.dirname(input.isolated), ["init", "--bare", input.isolated])
  await git(input.isolated, ["fetch", "--no-tags", input.cached, input.source, targetBefore])
  await git(input.isolated, ["update-ref", "refs/heads/backport-source", input.source])
  await git(input.isolated, ["update-ref", "refs/heads/backport-target", targetBefore])
  await git(input.isolated, ["symbolic-ref", "HEAD", "refs/heads/backport-target"])
  await git(path.dirname(input.agent), ["clone", "--no-local", input.isolated, input.agent])
  if (
    (
      await command(
        ["git", "-C", input.agent, "cat-file", "-e", `${input.gold}^{commit}`],
        path.dirname(input.agent),
        30_000,
      )
    ).code === 0
  )
    throw new Error("Gold answer is reachable from source history; refusing to expose it to the agent")
  return targetBefore
}

/** Validate the exported implementation patch independently of the agent's Docker check. */
export async function verifyPatch(input: {
  isolated: string
  cached: string
  targetBefore: string
  gold: string
  patch: string
  evaluation: string
  verify: string[] | "agent"
  verifyDirectory?: string
  logs: string
  agent?: string
}) {
  await git(path.dirname(input.evaluation), ["clone", "--no-local", input.isolated, input.evaluation])
  await git(input.evaluation, ["checkout", "--detach", input.targetBefore])
  await git(input.evaluation, ["apply", "--check", "--", input.patch])
  await git(input.evaluation, ["apply", "--index", "--", input.patch])
  const actualTree = (await git(input.evaluation, ["write-tree"])).trim()
  const goldTree = (await git(input.cached, ["rev-parse", `${input.gold}^{tree}`])).trim()
  if (input.verify === "agent") {
    if (!input.agent) throw new Error("Agent artifact directory is required to replay its validation command")
    await git(input.evaluation, ["reset", "--hard", input.targetBefore])
    const artifacts = [
      path.join(input.agent, ".patches/auto_env/target/environment.patch"),
      input.patch,
      path.join(input.agent, ".patches/auto_auditor/test_cases.patch"),
    ]
    for (const artifact of artifacts) {
      if (!(await Bun.file(artifact).exists()) && artifact !== input.patch) continue
      if ((await Bun.file(artifact).size) === 0) continue
      await git(input.evaluation, ["apply", "--index", "--", artifact])
    }
  }
  const cwd = path.resolve(input.evaluation, input.verifyDirectory ?? ".")
  if (cwd !== input.evaluation && !cwd.startsWith(input.evaluation + path.sep))
    throw new Error("verifyDirectory must be inside the target checkout")
  const script = input.agent && path.join(input.agent, ".patches/auto_env/target/docker_command.sh")
  const verify = input.verify === "agent" && script ? ["sh", script] : input.verify
  if (verify === "agent") throw new Error("Agent verification script is missing")
  const checked = await command(
    verify,
    cwd,
    20 * 60_000,
    path.join(input.logs, "verify.log"),
    path.join(input.logs, "verify.stderr"),
  )
  if (checked.code !== 0) throw new Error(`Verification exited ${checked.code}; see verify.log and verify.stderr`)
  return actualTree === goldTree
}

async function git(cwd: string, args: string[]) {
  const result = await command(["git", ...args], cwd, 10 * 60_000)
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.stderr.trim()}`)
  return result.stdout
}

async function command(args: string[], cwd: string, timeout: number, stdout?: string, stderr?: string) {
  const process = Bun.spawn(args, {
    cwd,
    stdout: stdout ? Bun.file(stdout) : "pipe",
    stderr: stderr ? Bun.file(stderr) : "pipe",
    stdin: "ignore",
    signal: AbortSignal.timeout(timeout),
  })
  const output = typeof process.stdout === "number" ? undefined : new Response(process.stdout).text()
  const errors = typeof process.stderr === "number" ? undefined : new Response(process.stderr).text()
  const code = await process.exited
  return { code, stdout: (await output) ?? "", stderr: (await errors) ?? "" }
}

if (import.meta.main)
  await main(Bun.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
