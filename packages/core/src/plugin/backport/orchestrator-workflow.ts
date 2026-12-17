export * as OrchestratorWorkflow from "./orchestrator-workflow.js"

import type { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { gitExecutable } from "../../util/git-executable.js"
import { VcsPatch } from "../../vcs/patch.js"
import { AuditorEvidence } from "./auditor-evidence.js"

export const RunID = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/))
export const runDirectory = (tmp: string, sessionID: string, runID: string) =>
  path.join(tmp, "backport", digest(sessionID), runID)
export const locks = KeyedMutex.makeUnsafe<string>()
const digest = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex")

const ImageID = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/))
const decodeImageID = Schema.decodeUnknownEffect(ImageID)
export const Image = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-zA-Z0-9./:_-]*$/)),
  id: Schema.optionalKey(ImageID),
})
export const Command = Schema.NonEmptyArray(Schema.String).check(Schema.isMaxLength(100))
export const Suite = Schema.Struct({ ...AuditorEvidence.Suite.fields, command: Command })
const decodeSuite = Schema.decodeUnknownEffect(Schema.fromJsonString(Suite))
const Artifact = Schema.Struct({ path: Schema.String, digest: Schema.String })
export const State = Schema.Struct({
  sourceBefore: Schema.String,
  sourceAfter: Schema.String,
  target: Schema.String,
  image: Image,
  build: Command,
  original: Artifact,
  workspaces: Schema.Struct({ orchestrator: Schema.String, patcher: Schema.String }),
  backport: Schema.optionalKey(Artifact),
  auditorSession: Schema.optionalKey(Schema.String),
  targetSuite: Schema.optionalKey(Artifact),
  applied: Schema.optionalKey(Schema.String),
  finalPatch: Schema.optionalKey(Schema.String),
})
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(State))

export function repository(input: string, directory: string) {
  if (!input.includes("://")) return path.resolve(directory, input)
  const url = URL.parse(input)
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href
}

export function make(processes: AppProcess.Interface, fs: FSUtil.Interface) {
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
  const checked = Effect.fnUntraced(function* (cwd: string, args: string[]) {
    const result = yield* git(cwd, args).pipe(Effect.flatMap(AppProcess.requireSuccess))
    if (result.stdoutTruncated) return yield* Effect.fail(new Error("Git output exceeded the backport size limit"))
    return result.stdout
  })
  const status = (directory: string) =>
    fs.readFileString(path.join(directory, "state.json")).pipe(Effect.flatMap(decodeState))
  const remember = (directory: string, message: string) =>
    fs.writeFileString(path.join(directory, "memory.md"), `\n${message}\n`, { flag: "a" })
  const save = Effect.fnUntraced(function* (directory: string, state: typeof State.Type) {
    if (!state.finalPatch)
      yield* fs.remove(path.join(directory, ".patches/orchestrator/backport.patch"), { force: true })
    yield* fs.writeJson(path.join(directory, "state.json"), state)
  })
  const checkout = Effect.fnUntraced(function* (directory: string, worktree: string, commit: string) {
    yield* fs.ensureDir(path.dirname(worktree))
    yield* checked(directory, [
      "clone",
      "--shared",
      "--no-checkout",
      "--",
      path.join(directory, "repository"),
      worktree,
    ])
    yield* checked(worktree, ["checkout", "--detach", commit])
  })
  const readArtifact = Effect.fnUntraced(function* (artifact: typeof Artifact.Type) {
    const content = yield* fs.readFile(artifact.path)
    if (digest(content) !== artifact.digest) return yield* Effect.fail(new Error(`Artifact changed: ${artifact.path}`))
    return content
  })
  const capture = (worktree: string, commit: string) =>
    checked(worktree, ["diff", "--binary", "--no-ext-diff", "--no-textconv", commit, "--"])
  const readReport = Effect.fnUntraced(function* (worktree: string, name: string) {
    const file = path.join(worktree, name)
    const info = yield* fs.stat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    )
    if (!info) return
    if (info.type !== "File" || info.size > 2_000_000 || (yield* fs.realPath(file)) !== file)
      return yield* Effect.fail(new Error(`Invalid test report: ${name}`))
    return yield* fs.readFileString(file)
  })

  return {
    status,
    prepare: Effect.fnUntraced(function* (
      directory: string,
      input: {
        repository: string
        sourceBefore?: string
        sourceAfter: string
        target: string
        image: typeof Image.Type
        build: typeof Command.Type
      },
    ) {
      yield* fs.ensureDir(directory)
      const repo = path.join(directory, "repository")
      yield* checked(directory, ["clone", "--bare", "--no-local", "--", input.repository, repo])
      const resolve = Effect.fnUntraced(function* (ref: string) {
        if ((yield* git(repo, ["cat-file", "-e", `${ref}^{commit}`])).exitCode !== 0)
          yield* checked(repo, ["fetch", "--no-tags", "origin", ref])
        return (yield* checked(repo, ["rev-parse", "--verify", `${ref}^{commit}`])).toString("utf8").trim()
      })
      const sourceAfter = yield* resolve(input.sourceAfter)
      const target = yield* resolve(input.target)
      const parents = (yield* checked(repo, ["rev-list", "--parents", "-n", "1", sourceAfter]))
        .toString("utf8")
        .trim()
        .split(" ")
        .slice(1)
      const before = input.sourceBefore ?? (parents.length === 1 ? parents[0] : undefined)
      if (!before) return yield* Effect.fail(new Error("Supply sourceBefore explicitly for a root or merge commit"))
      const sourceBefore = yield* resolve(before)
      yield* checked(repo, ["merge-base", "--is-ancestor", sourceBefore, sourceAfter])
      yield* checked(repo, ["update-ref", "refs/heads/backport-source", sourceAfter])
      yield* checked(repo, ["update-ref", "refs/heads/backport-target", target])
      const patch = yield* checked(repo, [
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        sourceBefore,
        sourceAfter,
        "--",
      ])
      if (!patch.length) return yield* Effect.fail(new Error("The source commits have no changes between them"))
      const original = path.join(directory, ".patches/orchestrator/original.patch")
      yield* fs.writeWithDirs(original, patch)
      const workspaces = {
        orchestrator: path.join(directory, ".workspace/orchestrator"),
        patcher: path.join(directory, ".workspace/auto_patcher"),
      }
      yield* checkout(directory, workspaces.orchestrator, target)
      yield* checkout(directory, workspaces.patcher, target)
      const state: typeof State.Type = {
        sourceBefore,
        sourceAfter,
        target,
        image: input.image,
        build: input.build,
        original: { path: original, digest: digest(patch) },
        workspaces,
      }
      yield* save(directory, state)
      yield* remember(
        directory,
        `# Backport ${sourceAfter} onto ${target}\nSource before: ${sourceBefore}\nImage: ${input.image.name}`,
      )
      return { ...state, patcherOutput: path.join(directory, ".patches/auto_patcher/backport.patch") }
    }),

    update: Effect.fnUntraced(function* (
      directory: string,
      input: { summary: string; auditorSession?: string; useAdaptedPatch?: boolean },
    ) {
      const state = yield* status(directory)
      const patch = path.join(directory, ".patches/auto_patcher/backport.patch")
      const content = input.useAdaptedPatch ? yield* fs.readFile(patch) : undefined
      if (content && !content.length) return yield* Effect.fail(new Error("The adapted patch is empty"))
      const next: typeof State.Type = {
        ...state,
        ...(input.auditorSession === undefined ? {} : { auditorSession: input.auditorSession }),
        ...(content ? { backport: { path: patch, digest: digest(content) } } : {}),
      }
      if (content) {
        const { applied, targetSuite, finalPatch, ...candidate } = next
        yield* save(directory, candidate)
        yield* remember(directory, input.summary)
        return candidate
      }
      yield* remember(directory, input.summary)
      yield* save(directory, next)
      return next
    }),

    submit: Effect.fnUntraced(function* (directory: string, suite: typeof Suite.Type) {
      const state = yield* status(directory)
      if (!state.applied)
        return yield* Effect.fail(new Error("Apply the production patch before submitting patched-target tests"))
      const issue = AuditorEvidence.checkSuite(suite)
      if (issue) return yield* Effect.fail(new Error(issue))
      const manifest = path.join(directory, ".patches/auto_auditor/target", `suite-${randomUUID()}.json`)
      const content = JSON.stringify(suite, null, 2)
      yield* fs.writeWithDirs(manifest, content)
      const { finalPatch, ...next } = state
      yield* save(directory, { ...next, targetSuite: { path: manifest, digest: digest(content) } })
      yield* remember(directory, `Patched-target suite: ${manifest}`)
      return { path: manifest, expected: suite.expected }
    }),

    apply: Effect.fnUntraced(function* (directory: string) {
      const { applied, finalPatch, targetSuite, ...state } = yield* status(directory)
      const worktree = path.join(directory, ".workspace/orchestrator")
      yield* save(directory, state)
      yield* checked(worktree, ["reset", "--hard", state.target])
      yield* checked(worktree, ["clean", "-fdx"])
      const patch = yield* readArtifact(state.backport ?? state.original)
      const result = yield* git(worktree, ["apply", "--index", "-"], patch)
      if (result.exitCode !== 0)
        return { status: "needs_patch", worktree, diagnostics: result.stderr.toString("utf8") } as const
      yield* save(directory, { ...state, applied: digest(yield* capture(worktree, state.target)) })
      yield* remember(directory, `Applied production patch in ${worktree}`)
      return { status: "applied", worktree } as const
    }),

    validate: Effect.fnUntraced(function* (
      directory: string,
      authorize: (command: string) => Effect.Effect<void, Error>,
      buildOnly: boolean,
    ) {
      const { finalPatch, ...state } = yield* status(directory)
      if (!state.applied) return yield* Effect.fail(new Error("Apply the current production patch first"))
      const suite =
        buildOnly || !state.targetSuite
          ? undefined
          : yield* readArtifact(state.targetSuite).pipe(
              Effect.flatMap((content) => decodeSuite(new TextDecoder().decode(content))),
            )
      if (!buildOnly && !suite) return yield* Effect.fail(new Error("Submit a patched-target test suite first"))
      yield* authorize(`docker image inspect ${state.image.name}`)
      const inspect = processes.run(
        ChildProcess.make("docker", ["image", "inspect", "--format", "{{.Id}}", state.image.name]),
        { timeout: "30 seconds", maxOutputBytes: 4096, maxErrorBytes: 4096 },
      )
      const local = yield* inspect
      const missing = local.exitCode !== 0 && /No such (?:image|object):/i.test(local.stderr.toString("utf8"))
      if (missing) {
        yield* authorize(`docker pull ${state.image.name}`)
        yield* remember(directory, `Docker image missing locally; pulling ${state.image.name}`)
        yield* processes
          .run(ChildProcess.make("docker", ["pull", state.image.name], { stdin: "ignore" }), {
            timeout: "20 minutes",
            maxOutputBytes: 16_000,
            maxErrorBytes: 16_000,
          })
          .pipe(Effect.flatMap(AppProcess.requireSuccess))
      }
      const image = yield* (missing ? inspect : Effect.succeed(local)).pipe(Effect.flatMap(AppProcess.requireSuccess))
      const imageID = yield* decodeImageID(image.stdout.toString("utf8").trim())
      if (state.image.id && state.image.id !== imageID)
        return yield* Effect.fail(new Error(`Docker image ID mismatch: expected ${state.image.id}, found ${imageID}`))
      yield* save(directory, state)
      const attempt = path.join(directory, "validation", `target-${randomUUID()}`)
      const worktree = path.join(attempt, "checkout")
      yield* checkout(directory, worktree, state.target)
      const backport = yield* readArtifact(state.backport ?? state.original)
      yield* git(worktree, ["apply", "--index", "-"], backport).pipe(Effect.flatMap(AppProcess.requireSuccess))
      if (state.applied !== digest(yield* capture(worktree, state.target)))
        return yield* Effect.fail(new Error("Fresh checkout does not match the applied production patch"))
      const run = Effect.fnUntraced(function* (command: typeof Command.Type, report?: string) {
        const name = `opencode-backport-${randomUUID()}`
        const args = [
          "run",
          "--rm",
          "--name",
          name,
          "--pull=never",
          "--network=none",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          ...(process.platform === "linux" && process.getuid && process.getgid
            ? ["--user", `${process.getuid()}:${process.getgid()}`]
            : []),
          "--mount",
          `type=bind,src=${worktree},dst=/checkout`,
          "--workdir",
          "/checkout",
          ...(report
            ? ["--env", `OPENCODE_AUDITOR_RESULT=${report}.json`, "--env", `OPENCODE_AUDITOR_REPORT=${report}.xml`]
            : []),
          "--entrypoint",
          command[0],
          imageID,
          ...command.slice(1),
        ]
        yield* authorize(`docker ${args.map((arg) => JSON.stringify(arg)).join(" ")}`)
        const result = yield* processes
          .run(ChildProcess.make("docker", args, { stdin: "ignore" }), {
            timeout: "10 minutes",
            maxOutputBytes: 64_000,
            maxErrorBytes: 64_000,
          })
          .pipe(
            Effect.ensuring(
              processes
                .run(ChildProcess.make("docker", ["rm", "-f", name]), { timeout: "15 seconds" })
                .pipe(Effect.ignore),
            ),
            Effect.result,
          )
        return {
          command: ["docker", ...args],
          exitCode: result._tag === "Success" ? result.success.exitCode : null,
          diagnostics:
            result._tag === "Success"
              ? `${result.success.stdout.toString("utf8")}\n${result.success.stderr.toString("utf8")}`
              : result.failure.message,
        }
      })
      return yield* Effect.gen(function* () {
        const build = yield* run(state.build)
        const evidence = path.join(attempt, "check.json")
        yield* fs.writeJson(evidence, { phase: "target", imageID, build })
        if (build.exitCode !== 0) return { status: "build_failed", evidence, build } as const
        if (state.applied !== digest(yield* capture(worktree, state.target)))
          return { status: "checkout_changed", evidence, build } as const
        if (!suite) return { status: "build_passed", evidence, build } as const
        const beforeTests = (yield* checked(worktree, ["write-tree"])).toString("utf8").trim()
        const index = (yield* checked(worktree, ["ls-files", "-z"])).toString("utf8").toLowerCase().split("\0")
        yield* AuditorEvidence.writeSuite(fs, worktree, suite, index)
        yield* checked(worktree, ["add", "-f", "--", ...suite.files.map((file) => file.path)])
        yield* fs.writeFile(path.join(attempt, "tests.patch"), yield* capture(worktree, beforeTests))
        const candidate = yield* capture(worktree, state.target)
        const report = `opencode-auditor-${randomUUID()}`
        const test = yield* run(suite.command, report)
        const json = yield* readReport(worktree, `${report}.json`)
        const xml = json === undefined ? yield* readReport(worktree, `${report}.xml`) : undefined
        if (json !== undefined) yield* fs.writeFileString(path.join(attempt, "results.json"), json)
        if (xml !== undefined) yield* fs.writeFileString(path.join(attempt, "junit.xml"), xml)
        const cases =
          json !== undefined
            ? AuditorEvidence.readJSON(json)
            : xml !== undefined
              ? AuditorEvidence.readJUnit(xml)
              : undefined
        const decision = AuditorEvidence.accepted("target", test.exitCode, suite.expected, cases ?? [])
        const head = (yield* checked(worktree, ["rev-parse", "HEAD"])).toString("utf8").trim()
        const unchanged = head === state.target && (yield* capture(worktree, state.target)).equals(candidate)
        const check: typeof AuditorEvidence.Check.Type = {
          ...test,
          diagnostics: [
            test.diagnostics,
            ...(!cases ? ["Missing or invalid case-results JSON or JUnit report"] : []),
            ...(!unchanged ? ["The test command changed the tracked checkout"] : []),
          ].join("\n"),
          phase: "target",
          evidence,
          cases: cases ?? [],
          missing: decision.missing,
          accepted: decision.accepted && unchanged,
          ...(json !== undefined ? { reportFormat: "json" } : xml !== undefined ? { reportFormat: "junit" } : {}),
        }
        yield* fs.writeJson(evidence, { ...check, imageID, build, scope: "patched-target-only" })
        yield* remember(directory, `Patched-target checks: ${evidence} (accepted: ${check.accepted})`)
        if (!check.accepted) return { status: "needs_review", evidence, build, check } as const
        const finalPatch = path.join(directory, ".patches/orchestrator/backport.patch")
        yield* fs.writeFile(finalPatch, backport)
        yield* save(directory, { ...state, finalPatch })
        return { status: "validated", finalPatch, evidence, build, check } as const
      }).pipe(Effect.ensuring(fs.remove(worktree, { recursive: true, force: true }).pipe(Effect.ignore)))
    }),
  }
}
