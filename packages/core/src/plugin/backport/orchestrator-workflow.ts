export * as OrchestratorWorkflow from "./orchestrator-workflow.js"

import { Effect, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { gitbash } from "../../shell/select.js"
import { gitExecutable } from "../../util/git-executable.js"
import { VcsPatch } from "../../vcs/patch.js"
import { AuditorEvidence } from "./auditor-evidence.js"

export const RunID = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/))
export const runDirectory = (tmp: string, sessionID: string, runID: string) =>
  path.join(tmp, "backport", createHash("sha256").update(sessionID).digest("hex"), runID)
export const locks = KeyedMutex.makeUnsafe<string>()

/** Worker identities accepted by progress updates and artifact ownership checks. */
export const Worker = Schema.Literals(["patcher", "auditor", "env-builder"])
/** Worker-produced files needed to assemble and validate a complete backport. */
export const ArtifactKind = Schema.Literals([
  "environmentSource",
  "environmentTarget",
  "backport",
  "sourceSuite",
  "targetSuite",
  "sourceCommand",
  "targetCommand",
])
/** A published file and the content hash recorded when Orchestrator registers it. */
const Artifact = Schema.Struct({ path: Schema.String, digest: Schema.String })
/** Persisted worker progress and dependencies used when Orchestrator resumes an existing child session. */
const WorkerState = Schema.Struct({
  sessionID: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["pending", "running", "waiting", "completed", "failed"]),
  waitingFor: Schema.Array(ArtifactKind),
})
/** An Orchestrator-recorded worker report containing progress, findings, and newly published artifact paths. */
export const Update = Schema.Struct({
  agent: Worker,
  status: WorkerState.fields.status,
  sessionID: Schema.optionalKey(Schema.String),
  waitingFor: Schema.optionalKey(WorkerState.fields.waitingFor),
  summary: Schema.String.check(Schema.isMinLength(1)),
  artifacts: Schema.Array(Schema.Struct({ kind: ArtifactKind, path: Schema.String })),
})
/** Durable run state shared by preparation, progress tracking, patch assembly, and validation operations. */
export const State = Schema.Struct({
  root: Schema.String,
  sourceBefore: Schema.String,
  sourceAfter: Schema.String,
  target: Schema.String,
  originalPatch: Schema.String,
  sourceMessage: Schema.String,
  files: Schema.Array(Schema.String),
  workspaces: Schema.Struct({
    orchestrator: Schema.String,
    patcher: Schema.String,
    auditor: Schema.String,
    environmentSource: Schema.String,
    environmentTarget: Schema.String,
    auditorBefore: Schema.optionalKey(Schema.String),
    auditorTarget: Schema.optionalKey(Schema.String),
  }),
  workers: Schema.Struct({ patcher: WorkerState, auditor: WorkerState, "env-builder": WorkerState }),
  artifacts: Schema.Struct({
    environmentSource: Schema.optionalKey(Artifact),
    environmentTarget: Schema.optionalKey(Artifact),
    backport: Schema.optionalKey(Artifact),
    // Retained for decoding runs made before suite manifests replaced the single test patch.
    tests: Schema.optionalKey(Artifact),
    sourceSuite: Schema.optionalKey(Artifact),
    targetSuite: Schema.optionalKey(Artifact),
    sourceCommand: Schema.optionalKey(Artifact),
    targetCommand: Schema.optionalKey(Artifact),
  }),
  // This hash ties successful source checks to the registered source environment, tests, and command.
  sourceValidation: Schema.optionalKey(Schema.String),
  targetBaseline: Schema.optionalKey(Schema.String),
  // Both hashes must still match before the assembled target can be validated.
  applied: Schema.optionalKey(Schema.Struct({ artifacts: Schema.String, candidate: Schema.String })),
  // Present only after successful target validation exports the implementation patch.
  finalPatch: Schema.optionalKey(Schema.String),
})
/** Decode persisted JSON and verify that it matches the workflow state schema. */
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(State))
/** Hash artifact contents or checkout diffs so later changes can invalidate validation. */
const digest = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex")
const utf8 = new TextDecoder()
/** Require each artifact to be registered as output from the worker responsible for creating it. */
const owners = {
  environmentSource: "env-builder",
  environmentTarget: "env-builder",
  sourceCommand: "env-builder",
  targetCommand: "env-builder",
  backport: "patcher",
  sourceSuite: "auditor",
  targetSuite: "auditor",
} as const

/** Return the shared publication paths for each worker's patches and Docker execution scripts. */
export function artifactPaths(root: string) {
  return {
    environmentSource: path.join(root, ".patches/auto_env/source/environment.patch"),
    environmentTarget: path.join(root, ".patches/auto_env/target/environment.patch"),
    backport: path.join(root, ".patches/auto_patcher/backport.patch"),
    sourceSuite: path.join(root, ".patches/auto_auditor/source/suite.json"),
    targetSuite: path.join(root, ".patches/auto_auditor/target/suite.json"),
    sourceCommand: path.join(root, ".patches/auto_env/source/docker_command.sh"),
    targetCommand: path.join(root, ".patches/auto_env/target/docker_command.sh"),
  }
}

/** Resolve a local repository path or accept an HTTPS URL without credentials, query parameters, or a fragment. */
export function repository(input: string, directory: string) {
  if (!input.includes("://")) return path.resolve(directory, input)
  const url = URL.parse(input)
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href
}

/** Create the Git, filesystem, and validation operations used by Orchestrator's backport tools. */
export function make(processes: AppProcess.Interface, fs: FSUtil.Interface) {
  /** Run Git without interactive prompts, with consistent checkout settings, a timeout, and bounded output. */
  const git = (cwd: string, args: string[], input?: Uint8Array) =>
    processes.run(
      ChildProcess.make(gitExecutable(), ["-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", ...args], {
        cwd,
        env: { GIT_TERMINAL_PROMPT: "0" },
        extendEnv: true,
        stdin: input ? { stream: Stream.succeed(input), endOnDone: true } : "ignore",
      }),
      { timeout: "5 minutes", maxOutputBytes: VcsPatch.MAX_PATCH_BYTES, maxErrorBytes: 16_000 },
    )
  /** Require Git to succeed and return complete stdout so truncated patches cannot enter the workflow. */
  const checked = Effect.fnUntraced(function* (cwd: string, args: string[]) {
    const result = yield* git(cwd, args).pipe(Effect.flatMap(AppProcess.requireSuccess))
    if (result.stdoutTruncated) return yield* Effect.fail(new Error("Git output exceeded the backport size limit"))
    return result.stdout
  })
  /** Read and validate a run's saved state so the workflow can resume across tool calls. */
  const load = (directory: string) =>
    fs.readFileString(path.join(directory, "state.json")).pipe(Effect.flatMap(decodeState))
  /** Save the current state and remove the final patch export whenever it is no longer marked valid. */
  const save = Effect.fnUntraced(function* (directory: string, state: typeof State.Type) {
    yield* fs.writeJson(path.join(directory, "state.json"), state)
    if (!state.finalPatch)
      yield* fs.remove(path.join(state.root, ".patches/orchestrator/backport.patch"), { force: true })
  })
  /** Append progress, findings, or validation evidence to the run's shared memory.md log. */
  const remember = (state: typeof State.Type, summary: string) =>
    fs.writeFileString(path.join(state.root, "memory.md"), `\n${summary}\n`, { flag: "a" })
  /** Include staged test files and tracked modifications, but ignore build output outside the index. */
  const capture = (worktree: string, commit: string) =>
    checked(worktree, ["diff", "--binary", "--no-ext-diff", "--no-textconv", commit, "--"])
  /** Identify the registered source environment, tests, and command covered by source validation. */
  const sourceStamp = (state: typeof State.Type) =>
    digest(
      JSON.stringify([state.artifacts.environmentSource, state.artifacts.sourceSuite, state.artifacts.sourceCommand]),
    )
  const baselineStamp = (state: typeof State.Type) =>
    digest(
      JSON.stringify([state.artifacts.environmentTarget, state.artifacts.targetSuite, state.artifacts.targetCommand]),
    )
  /** Identify the complete registered artifact set that must match the assembled target candidate. */
  const targetStamp = (state: typeof State.Type) => digest(JSON.stringify(state.artifacts))
  const registered = Effect.fnUntraced(function* (state: typeof State.Type, kind: typeof ArtifactKind.Type) {
    const artifact = state.artifacts[kind]
    if (!artifact) return yield* Effect.fail(new Error(`Missing artifact: ${kind}`))
    const content = yield* fs.readFile(artifact.path)
    if (digest(content) !== artifact.digest)
      return yield* Effect.fail(new Error(`${kind} changed; register its updated location before continuing`))
    return { ...artifact, content }
  })
  const verify = (state: typeof State.Type, kinds: readonly (typeof ArtifactKind.Type)[]) =>
    Effect.forEach(kinds, (kind) => registered(state, kind), { discard: true })
  const sourceArtifacts = ["environmentSource", "sourceSuite", "sourceCommand"] as const
  const targetArtifacts = ["environmentTarget", "targetSuite", "targetCommand"] as const
  const applyArtifact = Effect.fnUntraced(function* (
    state: typeof State.Type,
    worktree: string,
    kind: "environmentSource" | "environmentTarget" | "backport",
  ) {
    const artifact = yield* registered(state, kind)
    if (!artifact.content.length) return
    const result = yield* git(worktree, ["apply", "--index", "-"], artifact.content)
    if (result.exitCode !== 0)
      return { status: "needs_patch", worktree, artifact: kind, diagnostics: result.stderr.toString("utf8") } as const
  })
  const materialize = Effect.fnUntraced(function* (
    state: typeof State.Type,
    worktree: string,
    kind: "sourceSuite" | "targetSuite",
  ) {
    const artifact = yield* registered(state, kind)
    const parsed = yield* AuditorEvidence.decodeSuite(utf8.decode(artifact.content))
    if (kind === "targetSuite" && parsed.sourceStamp !== sourceStamp(state))
      return yield* Effect.fail(new Error("Adapt and submit the target suite from the currently accepted source suite"))
    const index = (yield* checked(worktree, ["ls-files", "-z"])).toString("utf8").toLowerCase().split("\0")
    yield* AuditorEvidence.writeSuite(fs, worktree, parsed, index)
    yield* checked(worktree, ["add", "-f", "--", ...parsed.files.map((file) => file.path)])
    return parsed
  })
  /** Require the repository copy to remain at its assigned base commit before applying patches or running checks. */
  const ensureCommit = Effect.fnUntraced(function* (worktree: string, commit: string) {
    const head = (yield* checked(worktree, ["rev-parse", "HEAD"])).toString("utf8").trim()
    if (head !== commit) return yield* Effect.fail(new Error("The checkout is no longer at its assigned commit"))
  })
  const checkout = Effect.fnUntraced(function* (directory: string, worktree: string, commit: string) {
    yield* fs.ensureDir(path.dirname(worktree))
    yield* checked(directory, [
      "clone",
      "--no-checkout",
      "--no-local",
      "--",
      path.join(directory, "repository"),
      worktree,
    ])
    yield* checked(worktree, ["checkout", "--detach", commit])
  })

  const readReport = Effect.fnUntraced(function* (worktree: string, name: string) {
    const file = path.join(worktree, name)
    const info = yield* fs.stat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    )
    if (!info) return { found: false } as const
    if (info.type !== "File" || info.size > 2_000_000 || (yield* fs.realPath(file)) !== file)
      return { found: true, text: undefined } as const
    return { found: true, text: yield* fs.readFileString(file) } as const
  })

  const runCheck = Effect.fnUntraced(function* (
    directory: string,
    state: typeof State.Type,
    phase: typeof AuditorEvidence.Version.Type,
    authorize: (command: string) => Effect.Effect<void, Error>,
  ) {
    const source = phase === "source-before" || phase === "source-after"
    const commit = phase === "source-before" ? state.sourceBefore : source ? state.sourceAfter : state.target
    const suiteKind = source ? "sourceSuite" : "targetSuite"
    const command = yield* registered(state, source ? "sourceCommand" : "targetCommand")
    const shell = process.platform === "win32" ? (gitbash() ?? "sh") : "sh"
    yield* authorize(`${shell} ${command.path}`)

    // Every attempt gets a new checkout and fresh report path. Even a script left running by Docker
    // after a host timeout cannot write into a later attempt's checkout or report.
    const attempt = path.join(directory, "validation", `${phase}-${randomUUID()}`)
    const worktree = path.join(attempt, "checkout")
    yield* checkout(directory, worktree, commit)
    const environment = yield* applyArtifact(state, worktree, source ? "environmentSource" : "environmentTarget")
    if (environment) return environment
    if (phase === "target") {
      const conflict = yield* applyArtifact(state, worktree, "backport")
      if (conflict) return conflict
    }
    const preSuite = (yield* checked(worktree, ["write-tree"])).toString("utf8").trim()
    const suite = yield* materialize(state, worktree, suiteKind)
    yield* fs.writeFile(
      path.join(attempt, "tests.patch"),
      yield* checked(worktree, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", preSuite, "--"]),
    )
    const candidate = yield* capture(worktree, commit)
    if (phase === "target" && state.applied?.candidate !== digest(candidate))
      return yield* Effect.fail(new Error("The fresh validation checkout does not match the assembled target"))
    const reportID = randomUUID()
    const jsonReport = `opencode-results-${reportID}.json`
    const junitReport = `opencode-junit-${reportID}.xml`
    const script = path.join(attempt, "docker_command.sh")
    yield* fs.writeFile(script, command.content)
    const args = [script.replaceAll("\\", "/")]
    const execution = yield* processes
      .run(
        ChildProcess.make(shell, args, {
          cwd: worktree,
          stdin: "ignore",
          env: { OPENCODE_AUDITOR_RESULT: jsonReport, OPENCODE_AUDITOR_REPORT: junitReport },
          extendEnv: true,
        }),
        { timeout: "10 minutes", maxOutputBytes: 64_000, maxErrorBytes: 64_000 },
      )
      .pipe(Effect.result)
    const canonicalWorktree = yield* fs.realPath(worktree)
    const json = yield* readReport(canonicalWorktree, jsonReport)
    // A malformed preferred report is a failure, even if the runner also wrote a JUnit file.
    const report = json.found ? json : yield* readReport(canonicalWorktree, junitReport)
    const reportFormat = report.found ? (json.found ? "json" : "junit") : undefined
    const cases =
      report.text === undefined
        ? undefined
        : (json.found ? AuditorEvidence.readJSON : AuditorEvidence.readJUnit)(report.text)
    if (report.text !== undefined)
      yield* fs.writeFileString(path.join(attempt, json.found ? "results.json" : "junit.xml"), report.text)
    const exitCode = execution._tag === "Success" ? execution.success.exitCode : null
    const output =
      execution._tag === "Success"
        ? [execution.success.stdout.toString("utf8"), execution.success.stderr.toString("utf8")].join("\n")
        : execution.failure.message
    const unchanged =
      execution._tag === "Success" &&
      (yield* checked(worktree, ["rev-parse", "HEAD"])).toString("utf8").trim() === commit &&
      (yield* capture(worktree, commit)).equals(candidate)
    const evidence = path.join(attempt, "check.json")
    const decision = AuditorEvidence.accepted(phase, exitCode, suite.expected, cases ?? [])
    const check: typeof AuditorEvidence.Check.Type = {
      phase,
      command: [shell, ...args],
      exitCode,
      diagnostics: [
        output,
        ...(!cases ? ["Missing or invalid test evidence: expected case-results JSON or JUnit XML"] : []),
        ...(!unchanged && execution._tag === "Success" ? ["Validation modified the tracked candidate"] : []),
      ].join("\n"),
      cases: cases ?? [],
      missing: decision.missing,
      accepted: decision.accepted && unchanged,
      evidence,
      ...(reportFormat === undefined ? {} : { reportFormat }),
    }
    yield* fs.writeJson(evidence, {
      ...check,
      commit,
      suite: state.artifacts[suiteKind],
      environment: state.artifacts[source ? "environmentSource" : "environmentTarget"],
      script: { path: command.path, digest: command.digest },
      backport: phase === "target" ? state.artifacts.backport : undefined,
    })
    yield* remember(
      state,
      `## ${phase} validation\n${JSON.stringify({ exitCode, accepted: check.accepted, evidence })}`,
    )
    return { status: "checked", check } as const
  })

  return {
    /** Reload the saved commits, workspaces, worker progress, artifacts, and validation state. */
    status: load,
    /**
     * Resolve the source and target commits, infer the source parent when possible, and save the original change.
     * Create isolated repository copies for workers, shared artifact directories, initial state, and memory.md.
     */
    prepare: Effect.fnUntraced(function* (
      directory: string,
      input: { repository: string; sourceBefore?: string; sourceAfter: string; target: string; root?: string },
    ) {
      const root = input.root ?? directory
      const workspaces = {
        orchestrator: path.join(root, ".workspace/orchestrator"),
        patcher: path.join(root, ".workspace/auto_patcher"),
        auditor: path.join(root, ".workspace/auto_auditor"),
        environmentSource: path.join(root, ".workspace/auto_env/source"),
        environmentTarget: path.join(root, ".workspace/auto_env/target"),
        auditorBefore: path.join(root, ".workspace/auto_auditor_before"),
        auditorTarget: path.join(root, ".workspace/auto_auditor_target"),
      }
      const paths = artifactPaths(root)
      for (const file of [...Object.values(workspaces), ...Object.values(paths)]) {
        if (yield* fs.exists(file)) return yield* Effect.fail(new Error(`Backport path already exists: ${file}`))
      }
      yield* fs.ensureDir(directory)
      // Resolve inputs before creating worker copies, so missing merge-parent input is retryable.
      const repository = path.join(directory, "repository")
      yield* checked(directory, ["clone", "--bare", "--no-local", "--", input.repository, repository])
      /** Resolve a commit reference to its full ID, fetching it from the origin when it is missing locally. */
      const resolve = Effect.fnUntraced(function* (ref: string) {
        if ((yield* git(repository, ["cat-file", "-e", `${ref}^{commit}`])).exitCode !== 0)
          yield* checked(repository, ["fetch", "--no-tags", "origin", ref])
        return (yield* checked(repository, ["rev-parse", "--verify", `${ref}^{commit}`])).toString("utf8").trim()
      })
      const sourceAfter = yield* resolve(input.sourceAfter)
      const target = yield* resolve(input.target)
      const parents = (yield* checked(repository, ["rev-list", "--parents", "-n", "1", sourceAfter]))
        .toString("utf8")
        .trim()
        .split(" ")
        .slice(1)
      const parent = input.sourceBefore ?? (parents.length === 1 ? parents[0] : undefined)
      if (!parent)
        return yield* Effect.fail(
          new Error("Supply sourceBefore explicitly for a source commit with zero or multiple parents"),
        )
      const sourceBefore = yield* resolve(parent)
      yield* checked(repository, ["merge-base", "--is-ancestor", sourceBefore, sourceAfter])
      // A fetched commit may have no branch; make both versions reachable in every worker clone.
      yield* checked(repository, ["update-ref", "refs/heads/backport-source", sourceAfter])
      yield* checked(repository, ["update-ref", "refs/heads/backport-target", target])
      const range = [sourceBefore, sourceAfter]
      const patch = yield* checked(repository, ["diff", "--binary", "--no-ext-diff", "--no-textconv", ...range, "--"])
      if (!patch.length) return yield* Effect.fail(new Error("The source commits have no changes between them"))
      const files = yield* checked(repository, ["diff", "--name-only", "-z", ...range, "--"])
      const source = yield* checked(repository, ["show", "-s", "--format=%s%n%n%b", sourceAfter])
      yield* Effect.forEach(
        Object.entries(workspaces),
        ([worker, worktree]) =>
          checkout(
            directory,
            worktree,
            worker === "auditorBefore"
              ? sourceBefore
              : worker === "auditor" || worker === "environmentSource"
                ? sourceAfter
                : target,
          ),
        { concurrency: 3 },
      )
      yield* Effect.forEach(new Set(Object.values(paths).map((file) => path.dirname(file))), fs.ensureDir, {
        concurrency: 4,
      })
      const originalPatch = path.join(root, ".patches/orchestrator/original.patch")
      yield* fs.writeWithDirs(originalPatch, patch)
      const state: typeof State.Type = {
        root,
        sourceBefore,
        sourceAfter,
        target,
        originalPatch,
        sourceMessage: source.toString("utf8").trim().slice(0, 8_000),
        files: files.toString("utf8").split("\0").filter(Boolean),
        workspaces,
        workers: {
          patcher: { status: "pending", waitingFor: [] },
          auditor: { status: "pending", waitingFor: [] },
          "env-builder": { status: "pending", waitingFor: [] },
        },
        artifacts: {},
      }
      yield* save(directory, state)
      yield* remember(
        state,
        `# Backport ${sourceAfter} to ${target}\n\nSource before: ${sourceBefore}\nOriginal patch: ${originalPatch}\nWorkspaces: ${JSON.stringify(workspaces)}\nExpected artifacts: ${JSON.stringify(paths)}`,
      )
      return { status: "prepared", ...state, paths, memory: path.join(root, "memory.md") } as const
    }),

    submit: Effect.fnUntraced(function* (
      directory: string,
      stage: typeof AuditorEvidence.Stage.Type,
      suite: typeof AuditorEvidence.Suite.Type,
    ) {
      const state = yield* load(directory)
      if (stage === "target-before" && state.sourceValidation !== sourceStamp(state))
        return yield* Effect.fail(new Error("Validate the current source suite before adapting it to the target"))
      const issue = AuditorEvidence.checkSuite(suite)
      if (issue) return yield* Effect.fail(new Error(issue))
      const kind = stage === "source" ? "sourceSuite" : "targetSuite"
      const folder = path.dirname(artifactPaths(state.root)[kind])
      const file = path.join(folder, `suite-${randomUUID()}.json`)
      yield* fs.writeWithDirs(
        file,
        JSON.stringify(
          {
            ...suite,
            ...(stage === "target-before" ? { sourceStamp: sourceStamp(state) } : {}),
          },
          null,
          2,
        ),
      )
      return { kind, path: file, expected: suite.expected } as const
    }),

    /**
     * Record worker progress and register artifact paths after checking their owner, directory, and contents.
     * Hash updated files, invalidate affected validation and target assembly, and append a memory log entry.
     */
    update: Effect.fnUntraced(function* (directory: string, input: typeof Update.Type) {
      const state = yield* load(directory)
      const artifacts = { ...state.artifacts }
      const paths = artifactPaths(state.root)
      for (const artifact of input.artifacts) {
        if (owners[artifact.kind] !== input.agent)
          return yield* Effect.fail(new Error(`${input.agent} does not own ${artifact.kind}`))
        const file = yield* fs.realPath(artifact.path)
        const expected = yield* fs.realPath(path.dirname(paths[artifact.kind]))
        if (path.dirname(file) !== expected)
          return yield* Effect.fail(new Error(`${artifact.kind} must be published in ${expected}`))
        const content = yield* fs.readFile(file)
        if (!content.length && artifact.kind !== "environmentSource" && artifact.kind !== "environmentTarget")
          return yield* Effect.fail(new Error(`${artifact.kind} must not be empty`))
        if (artifact.kind === "sourceSuite" || artifact.kind === "targetSuite") {
          const suite = yield* AuditorEvidence.decodeSuite(utf8.decode(content))
          const issue = AuditorEvidence.checkSuite(suite)
          if (issue) return yield* Effect.fail(new Error(issue))
          if (
            artifact.kind === "targetSuite" &&
            (state.sourceValidation !== sourceStamp(state) || suite.sourceStamp !== state.sourceValidation)
          )
            return yield* Effect.fail(
              new Error("Target suite must be submitted against the currently accepted source suite"),
            )
        }
        artifacts[artifact.kind] = { path: file, digest: digest(content) }
      }
      const next = {
        ...state,
        artifacts,
        workers: {
          ...state.workers,
          [input.agent]: {
            ...state.workers[input.agent],
            status: input.status,
            waitingFor: input.waitingFor ?? [],
            sessionID: input.sessionID ?? state.workers[input.agent].sessionID,
          },
        },
        sourceValidation: input.artifacts.some((artifact) => sourceArtifacts.some((kind) => kind === artifact.kind))
          ? undefined
          : state.sourceValidation,
        targetBaseline: input.artifacts.some(
          (artifact) =>
            targetArtifacts.some((kind) => kind === artifact.kind) ||
            sourceArtifacts.some((kind) => kind === artifact.kind),
        )
          ? undefined
          : state.targetBaseline,
        applied: input.artifacts.length ? undefined : state.applied,
        finalPatch: input.artifacts.length ? undefined : state.finalPatch,
      }
      yield* save(directory, next)
      yield* remember(
        next,
        `## ${input.agent}: ${input.status}\n${input.summary}\nSession: ${next.workers[input.agent].sessionID ?? "unassigned"}\nWaiting for: ${next.workers[input.agent].waitingFor.join(", ")}\nArtifacts: ${JSON.stringify(input.artifacts)}`,
      )
      return next
    }),

    /** Rebuild the target candidate and save artifact and checkout hashes for the subsequent validation check. */
    apply: Effect.fnUntraced(function* (directory: string) {
      const state = yield* load(directory)
      yield* verify(state, [...targetArtifacts, "backport"])
      const worktree = state.workspaces.orchestrator
      yield* ensureCommit(worktree, state.target)
      yield* save(directory, { ...state, applied: undefined, finalPatch: undefined })
      yield* checked(worktree, ["reset", "--hard", state.target])
      yield* checked(worktree, ["clean", "-fdx"])
      const environment = yield* applyArtifact(state, worktree, "environmentTarget")
      if (environment) return environment
      const backport = yield* applyArtifact(state, worktree, "backport")
      if (backport) return backport
      yield* materialize(state, worktree, "targetSuite")
      const applied = { artifacts: targetStamp(state), candidate: digest(yield* capture(worktree, state.target)) }
      const result = { status: "applied", worktree } as const
      yield* save(directory, { ...state, applied, finalPatch: undefined })
      yield* remember(state, `## Target patch assembly\n${JSON.stringify(result)}`)
      return result
    }),

    validate: Effect.fnUntraced(function* (
      directory: string,
      phase: typeof AuditorEvidence.Stage.Type | "target",
      authorize: (command: string) => Effect.Effect<void, Error> = () => Effect.void,
    ) {
      const state = yield* load(directory)
      if (phase !== "source" && state.sourceValidation !== sourceStamp(state))
        return yield* Effect.fail(new Error("Validate the current source suite, environment, and command first"))
      yield* verify(state, sourceArtifacts)
      if (phase === "source") {
        yield* save(directory, {
          ...state,
          sourceValidation: undefined,
          targetBaseline: undefined,
          finalPatch: undefined,
        })
        const before = yield* runCheck(directory, state, "source-before", authorize)
        if (before.status !== "checked") return before
        if (before.check.exitCode === null) return { status: "needs_review", checks: [before.check] } as const
        const after = yield* runCheck(directory, state, "source-after", authorize)
        if (after.status !== "checked") return after
        const checks = [before.check, after.check]
        if (!checks.every((check) => check.accepted)) return { status: "needs_review", checks } as const
        yield* verify(state, sourceArtifacts)
        yield* save(directory, { ...state, sourceValidation: sourceStamp(state), finalPatch: undefined })
        return { status: "source_validated", checks } as const
      }
      yield* verify(state, targetArtifacts)
      if (phase === "target-before") {
        yield* save(directory, { ...state, targetBaseline: undefined, finalPatch: undefined })
        const result = yield* runCheck(directory, state, phase, authorize)
        if (result.status !== "checked") return result
        if (!result.check.accepted) return { status: "needs_review", checks: [result.check] } as const
        yield* verify(state, [...sourceArtifacts, ...targetArtifacts])
        yield* save(directory, { ...state, targetBaseline: baselineStamp(state), finalPatch: undefined })
        return { status: "target_baseline_validated", checks: [result.check] } as const
      }
      if (state.targetBaseline !== baselineStamp(state))
        return yield* Effect.fail(new Error("Verify that the current suite fails on the unpatched target first"))
      const worktree = state.workspaces.orchestrator
      yield* ensureCommit(worktree, state.target)
      if (
        state.applied?.artifacts !== targetStamp(state) ||
        state.applied.candidate !== digest(yield* capture(worktree, state.target))
      )
        return yield* Effect.fail(
          new Error("Apply the current environment, backport, and tests before target validation"),
        )
      yield* save(directory, { ...state, finalPatch: undefined })
      const result = yield* runCheck(directory, state, phase, authorize)
      if (result.status !== "checked") return result
      const checks = [result.check]
      if (!result.check.accepted) return { status: "needs_review", checks } as const
      yield* verify(state, [...sourceArtifacts, ...targetArtifacts])
      const backport = yield* registered(state, "backport")
      const finalPatch = path.join(state.root, ".patches/orchestrator/backport.patch")
      yield* fs.writeFile(finalPatch, backport.content)
      yield* save(directory, { ...state, finalPatch })
      yield* remember(state, `## Validated backport\n${finalPatch}`)
      return { status: "validated", finalPatch, checks } as const
    }),
  }
}
