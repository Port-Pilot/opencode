import { expect } from "bun:test"
import { OrchestratorWorkflow } from "@opencode/core/plugin/backport/orchestrator-workflow"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import path from "node:path"
import { git, initGit } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([AppProcess.node, FSUtil.node])))

const regression = (name: string, report: "json" | "junit") => `
if (!(await Bun.file('environment.txt').exists())) process.exit(2)
const passed = (await Bun.file('message.txt').text()).startsWith('the ')
${
  report === "json"
    ? `await Bun.write(Bun.env.OPENCODE_AUDITOR_RESULT, JSON.stringify({
  cases: [{ id: "Message/${name}", outcome: passed ? "passed" : "assertion_failure" }]
}))`
    : `await Bun.write(Bun.env.OPENCODE_AUDITOR_REPORT,
  '<testsuites><testsuite><testcase classname="Message" name="${name}">' +
  (passed ? '' : '<failure message="Expected correct spelling"/>') +
  '</testcase></testsuite></testsuites>')`
}
process.exit(passed ? 0 : 1)
`

const targetBaseline = Effect.fnUntraced(function* (
  workflow: ReturnType<typeof OrchestratorWorkflow.make>,
  run: string,
) {
  const suite = yield* workflow.submit(run, "target-before", {
    files: [{ path: "tests/target-regression.js", content: regression("olderSpelling", "junit") }],
    expected: ["Message#olderSpelling"],
    rationale: "Check the same corrected spelling using the older runner.",
  })
  yield* workflow.update(run, {
    agent: "auditor",
    status: "completed",
    summary: "Published the target-adapted suite.",
    artifacts: [suite],
  })
  return yield* workflow.validate(run, "target-before")
})

/** Publish a worker's complete Git diff, including new files, at its assigned shared artifact path. */
const publish = Effect.fnUntraced(function* (worktree: string, destination: string, files: Record<string, string>) {
  const fs = yield* FSUtil.Service
  yield* Effect.forEach(Object.entries(files), ([file, content]) =>
    fs.writeWithDirs(path.join(worktree, file), content),
  )
  const patch = yield* Effect.promise(async () => {
    await git(worktree, "add", "-A")
    return Bun.$`git diff --cached --binary --no-ext-diff --no-textconv HEAD --`.cwd(worktree).quiet().text()
  })
  yield* fs.writeFileString(destination, patch)
})

/** Prepare divergent source and target commits and register real worker artifacts for workflow integration checks. */
const fixture = Effect.fnUntraced(function* () {
  const dir = yield* tmpdirScoped()
  const fs = yield* FSUtil.Service
  const processes = yield* AppProcess.Service
  const workflow = OrchestratorWorkflow.make(processes, fs)
  const repository = path.join(dir.path, "source")
  // Different source and target wording makes the original patch conflict until AutoPatcher adapts it.
  const commits = yield* Effect.promise(async () => {
    await initGit(repository)
    await Bun.write(path.join(repository, "message.txt"), "teh message\n")
    await git(repository, "add", "message.txt")
    await git(repository, "commit", "-m", "initial")
    const before = (await Bun.$`git rev-parse HEAD`.cwd(repository).quiet().text()).trim()
    await git(repository, "branch", "older")
    await Bun.write(path.join(repository, "message.txt"), "the message\n")
    await git(repository, "commit", "-am", "Fix message spelling")
    const after = (await Bun.$`git rev-parse HEAD`.cwd(repository).quiet().text()).trim()
    await git(repository, "switch", "older")
    await Bun.write(path.join(repository, "message.txt"), "teh older message\n")
    await git(repository, "commit", "-am", "Older wording")
    return { before, after, target: (await Bun.$`git rev-parse HEAD`.cwd(repository).quiet().text()).trim() }
  })
  const run = path.join(dir.path, "run")
  const prepared = yield* workflow.prepare(run, {
    repository,
    root: repository,
    sourceAfter: commits.after.slice(0, 7),
    target: commits.target.slice(0, 7),
  })
  yield* workflow.update(run, {
    agent: "auditor",
    sessionID: "auditor-session",
    status: "running",
    summary: "Generate regression tests; request source environment when ready.",
    artifacts: [],
  })
  // Simulate parallel workers publishing independent implementation, test, and environment patches.
  yield* Effect.all(
    [
      publish(prepared.workspaces.patcher, prepared.paths.backport, { "message.txt": "the older message\n" }),
      publish(prepared.workspaces.environmentSource, prepared.paths.environmentSource, {
        "environment.txt": "source\n",
      }),
      publish(prepared.workspaces.environmentTarget, prepared.paths.environmentTarget, {
        "environment.txt": "target\n",
        "discarded.txt": "first candidate only\n",
      }),
    ],
    { concurrency: 4 },
  )
  // Exercise the generated script contract with real local processes; unit tests need no Docker daemon.
  const command = `#!/bin/sh\nif [ "$1" = build ]; then exit 0; fi\nexec '${process.execPath.replaceAll("'", "'\\''")}' regression.js\n`
  yield* fs.writeFileString(prepared.paths.sourceCommand, command)
  yield* fs.writeFileString(prepared.paths.targetCommand, command.replace("source-regression", "target-regression"))
  yield* workflow.update(run, {
    agent: "env-builder",
    status: "completed",
    summary: "Source and target execution environments are ready.",
    artifacts: (["environmentSource", "environmentTarget", "sourceCommand", "targetCommand"] as const).map((kind) => ({
      kind,
      path: prepared.paths[kind],
    })),
  })
  const suite = yield* workflow.submit(run, "source", {
    files: [{ path: "tests/source-regression.js", content: regression("spelling", "json") }],
    expected: ["Message/spelling"],
    rationale: "Check that the generated message uses the corrected spelling.",
  })
  yield* workflow.update(run, {
    agent: "auditor",
    status: "waiting",
    waitingFor: ["environmentSource", "sourceCommand"],
    summary: "Tests saved; waiting for source environment paths.",
    artifacts: [suite],
  })
  const probe = yield* workflow.probe(run, "missing")
  expect(probe).toMatchObject({ status: "conflict" })
  yield* workflow.update(run, {
    agent: "patcher",
    status: "completed",
    summary: "Adapted spelling fix to older wording.",
    artifacts: [{ kind: "backport", path: prepared.paths.backport }],
  })
  return { fs, workflow, repository, commits, run, prepared, suite }
})

// Cover source validation, correction of a conflicting backport, final export, and clean target retries.
it.live(
  "coordinates isolated copies and shared patches, validates source, and retries the target from a clean copy",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      expect(f.prepared).toMatchObject({
        status: "prepared",
        sourceBefore: f.commits.before,
        sourceAfter: f.commits.after,
        target: f.commits.target,
        files: ["message.txt"],
        sourceMessage: "Fix message spelling",
      })
      expect((yield* f.workflow.status(f.run)).probe?.status).toBe("conflict")
      expect(yield* f.fs.readFileString(path.join(f.prepared.workspaces.auditor, "message.txt"))).toBe("the message\n")
      expect(yield* f.fs.readFileString(path.join(f.prepared.workspaces.patcher, "message.txt"))).toBe(
        "the older message\n",
      )
      expect(yield* f.fs.readFileString(path.join(f.prepared.workspaces.orchestrator, "message.txt"))).toBe(
        "teh older message\n",
      )
      expect((yield* f.workflow.status(f.run)).workers.auditor).toEqual({
        status: "waiting",
        sessionID: "auditor-session",
        waitingFor: ["environmentSource", "sourceCommand"],
      })
      expect((yield* f.workflow.validate(f.run, "target").pipe(Effect.flip)).message).toContain("source suite")
      expect(yield* f.workflow.validate(f.run, "source")).toMatchObject({
        status: "source_validated",
        checks: [
          {
            phase: "source-before",
            exitCode: 1,
            cases: [{ id: "Message/spelling", outcome: "failed" }],
            reportFormat: "json",
            accepted: true,
          },
          {
            phase: "source-after",
            exitCode: 0,
            cases: [{ id: "Message/spelling", outcome: "passed" }],
            reportFormat: "json",
            accepted: true,
          },
        ],
      })
      expect(yield* targetBaseline(f.workflow, f.run)).toMatchObject({
        status: "target_baseline_validated",
        checks: [{ phase: "target-before", exitCode: 1, accepted: true, reportFormat: "junit" }],
      })

      // First publish the unadapted source change so the workflow must identify the conflicting artifact.
      yield* f.fs.writeFile(f.prepared.paths.backport, yield* f.fs.readFile(f.prepared.originalPatch))
      yield* f.workflow.update(f.run, {
        agent: "patcher",
        status: "completed",
        summary: "Publish original candidate for application review.",
        artifacts: [{ kind: "backport", path: f.prepared.paths.backport }],
      })
      expect(yield* f.workflow.apply(f.run)).toMatchObject({ status: "needs_patch", artifact: "backport" })
      yield* publish(f.prepared.workspaces.patcher, f.prepared.paths.backport, { "message.txt": "the older message\n" })
      yield* f.workflow.update(f.run, {
        agent: "patcher",
        status: "completed",
        summary: "Corrected conflict against the older target.",
        artifacts: [{ kind: "backport", path: f.prepared.paths.backport }],
      })
      expect(yield* f.workflow.apply(f.run)).toMatchObject({ status: "applied" })
      const validated = yield* f.workflow.validate(f.run, "target")
      expect(validated.status).toBe("validated")
      if (validated.status !== "validated") return yield* Effect.die("Expected a final patch")
      expect(yield* f.fs.readFileString(validated.finalPatch)).toBe(
        yield* f.fs.readFileString(f.prepared.paths.backport),
      )
      expect(yield* f.fs.readFileString(validated.finalPatch)).not.toContain("environment.txt")
      expect(yield* f.fs.readFileString(validated.finalPatch)).not.toContain("regression.js")

      // Replacing an environment patch must invalidate the export and remove obsolete files on reassembly.
      yield* f.fs.remove(path.join(f.prepared.workspaces.environmentTarget, "discarded.txt"))
      yield* publish(f.prepared.workspaces.environmentTarget, f.prepared.paths.environmentTarget, {
        "environment.txt": "target revision two\n",
      })
      yield* f.workflow.update(f.run, {
        agent: "env-builder",
        status: "completed",
        summary: "Updated target environment; remove the obsolete fixture.",
        artifacts: [{ kind: "environmentTarget", path: f.prepared.paths.environmentTarget }],
      })
      expect(yield* f.fs.exists(validated.finalPatch)).toBe(false)
      expect((yield* f.workflow.validate(f.run, "target").pipe(Effect.flip)).message).toContain("unpatched target")
      expect(yield* f.workflow.validate(f.run, "target-before")).toMatchObject({ status: "target_baseline_validated" })
      expect(yield* f.workflow.apply(f.run)).toMatchObject({ status: "applied" })
      expect(yield* f.fs.exists(path.join(f.prepared.workspaces.orchestrator, "discarded.txt"))).toBe(false)
      expect(yield* f.workflow.validate(f.run, "target")).toMatchObject({ status: "validated" })
      expect(yield* f.fs.readFileString(path.join(f.repository, "message.txt"))).toBe("teh older message\n")
      const memory = yield* f.fs.readFileString(f.prepared.memory)
      expect(memory).toContain("Generate regression tests")
      expect(memory).toContain("waiting for source environment")
      expect(memory).toContain("Corrected conflict")
      expect(memory).toContain(JSON.stringify(f.suite.path))
      expect(memory).toContain('"exitCode":0')
    }),
)

// Source dependencies, registered file contents, and the assembled checkout must match validation records.
it.live("invalidates changed source dependencies and rejects unregistered artifacts", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const command = yield* f.fs.readFileString(f.prepared.paths.sourceCommand)
    yield* f.workflow.update(f.run, {
      agent: "auditor",
      status: "running",
      summary: "Continue generating tests.",
      artifacts: [],
    })
    expect((yield* f.workflow.validate(f.run, "source").pipe(Effect.flip)).message).toContain("become idle")
    expect(yield* f.fs.exists(path.join(f.prepared.workspaces.auditor, "regression.js"))).toBe(true)
    yield* f.workflow.update(f.run, {
      agent: "auditor",
      status: "completed",
      summary: "Test generation finished.",
      artifacts: [],
    })
    // An edited script must be registered again, and its failing exit code must prevent source validation.
    yield* f.fs.writeFileString(f.prepared.paths.sourceCommand, "exit 7\n")
    expect((yield* f.workflow.validate(f.run, "source").pipe(Effect.flip)).message).toContain("sourceCommand changed")
    yield* f.workflow.update(f.run, {
      agent: "env-builder",
      status: "completed",
      summary: "Updated source command.",
      artifacts: [{ kind: "sourceCommand", path: f.prepared.paths.sourceCommand }],
    })
    expect(yield* f.workflow.validate(f.run, "source")).toMatchObject({
      status: "needs_review",
      checks: [
        { phase: "source-before", exitCode: 7, accepted: false, missing: ["Message/spelling"] },
        { phase: "source-after", exitCode: 7, accepted: false, missing: ["Message/spelling"] },
      ],
    })
    expect((yield* f.workflow.status(f.run)).sourceValidation).toBeUndefined()
    expect((yield* f.workflow.validate(f.run, "target").pipe(Effect.flip)).message).toContain("source suite")
    // Artifact ownership and publication directories are checked when outputs are registered.
    expect(
      (yield* f.workflow
        .update(f.run, {
          agent: "patcher",
          status: "completed",
          summary: "Wrong artifact owner.",
          artifacts: [f.suite],
        })
        .pipe(Effect.flip)).message,
    ).toContain("does not own")
    expect(
      (yield* f.workflow
        .update(f.run, {
          agent: "patcher",
          status: "completed",
          summary: "Outside shared folder.",
          artifacts: [{ kind: "backport", path: f.prepared.originalPatch }],
        })
        .pipe(Effect.flip)).message,
    ).toContain("must be published")
  }),
)

it.live("rejects target changes made before or during validation", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    expect(yield* f.workflow.validate(f.run, "source")).toMatchObject({ status: "source_validated" })
    const targetCommand = yield* f.fs.readFileString(f.prepared.paths.targetCommand)
    yield* f.fs.writeFileString(
      f.prepared.paths.targetCommand,
      `${targetCommand.replace("exec ", "")}
result=$?
if [ "$result" -eq 0 ]; then printf 'changed' > message.txt; fi
exit "$result"
`,
    )
    yield* f.workflow.update(f.run, {
      agent: "env-builder",
      status: "completed",
      summary: "Command modifies candidate after running tests.",
      artifacts: [{ kind: "targetCommand", path: f.prepared.paths.targetCommand }],
    })
    expect(yield* targetBaseline(f.workflow, f.run)).toMatchObject({ status: "target_baseline_validated" })
    yield* f.workflow.apply(f.run)
    yield* f.fs.writeFileString(
      path.join(f.prepared.workspaces.orchestrator, "message.txt"),
      "unexpected manual edit\n",
    )
    expect((yield* f.workflow.validate(f.run, "target").pipe(Effect.flip)).message).toContain("Apply the current")
    yield* f.workflow.apply(f.run)
    expect(yield* f.workflow.validate(f.run, "target")).toMatchObject({
      status: "needs_review",
      checks: [{ accepted: false, diagnostics: expect.stringContaining("modified the tracked candidate") }],
    })
    expect((yield* f.workflow.status(f.run)).finalPatch).toBeUndefined()
  }),
)

// Preparation must request an explicit base for root commits and preserve any existing worker workspace.
it.live("requires an explicit source-before for a root source commit and preserves existing workspace data", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const directory = path.join(f.repository, "another-run")
    expect(
      (yield* f.workflow
        .prepare(directory, { repository: f.repository, sourceAfter: f.commits.before, target: f.commits.target })
        .pipe(Effect.flip)).message,
    ).toContain("sourceBefore explicitly")
    expect(
      (yield* f.workflow
        .prepare(directory, {
          repository: f.repository,
          root: f.repository,
          sourceAfter: f.commits.after,
          target: f.commits.target,
        })
        .pipe(Effect.flip)).message,
    ).toContain("already exists")
    expect(yield* f.fs.readFileString(path.join(f.prepared.workspaces.patcher, "message.txt"))).toBe(
      "the older message\n",
    )
  }),
)

it.live("probes direct patch, distinguishes build and tests, exports without AutoPatcher", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const fs = yield* FSUtil.Service
    const processes = yield* AppProcess.Service
    const workflow = OrchestratorWorkflow.make(processes, fs)
    const repository = path.join(dir.path, "source")
    const commits = yield* Effect.promise(async () => {
      await initGit(repository)
      await Bun.write(path.join(repository, "message.txt"), "teh message\n")
      await git(repository, "add", "message.txt")
      await git(repository, "commit", "-m", "Before fix")
      const before = (await Bun.$`git rev-parse HEAD`.cwd(repository).quiet().text()).trim()
      await Bun.write(path.join(repository, "message.txt"), "the message\n")
      await git(repository, "commit", "-am", "Fix message")
      return { before, after: (await Bun.$`git rev-parse HEAD`.cwd(repository).quiet().text()).trim() }
    })
    const run = path.join(dir.path, "run")
      const prepared = yield* workflow.prepare(run, {
        repository,
        root: repository,
        sourceAfter: commits.after,
        target: commits.before,
      })
      yield* fs.writeFile(prepared.paths.backport, yield* fs.readFile(prepared.originalPatch))
      expect(
        (yield* workflow
          .update(run, {
            agent: "patcher",
            status: "completed",
            summary: "Attempt adaptation before the direct probe.",
            artifacts: [{ kind: "backport", path: prepared.paths.backport }],
          })
          .pipe(Effect.flip)).message,
      ).toContain("Probe the original patch")
      yield* fs.writeFileString(prepared.paths.environmentSource, "")
    yield* fs.writeFileString(prepared.paths.environmentTarget, "")
    const command = '#!/bin/sh\nif [ "$1" = build ]; then exit 0; fi\ngrep -qx "the message" message.txt\n'
    yield* fs.writeFileString(prepared.paths.sourceCommand, command)
    yield* fs.writeFileString(prepared.paths.targetCommand, command)
    yield* workflow.update(run, {
      agent: "env-builder",
      status: "completed",
      summary: "Build and existing regression check are available for both versions.",
      artifacts: (["environmentSource", "environmentTarget", "sourceCommand", "targetCommand"] as const).map(
        (kind) => ({ kind, path: prepared.paths[kind] }),
      ),
    })
    expect(yield* workflow.probe(run, "missing")).toMatchObject({
      status: "needs_tests",
      build: { exitCode: 0 },
    })
    expect((yield* workflow.status(run)).probe).toMatchObject({ coverage: "missing", build: { exitCode: 0 } })
    expect((yield* workflow.apply(run).pipe(Effect.flip)).message).toContain("Missing patches")
    yield* fs.writeFileString(prepared.paths.targetCommand, 'if [ "$1" = build ]; then exit 8; fi\nexit 9\n')
    yield* workflow.update(run, {
      agent: "env-builder",
      status: "completed",
      summary: "Test command for failed build and test outcomes.",
      artifacts: [{ kind: "targetCommand", path: prepared.paths.targetCommand }],
    })
    expect((yield* workflow.status(run)).probe).toBeUndefined()
    expect(yield* workflow.probe(run, "relevant")).toMatchObject({
      status: "build_failed",
      build: { exitCode: 8 },
      tests: undefined,
    })
    yield* fs.writeFileString(prepared.paths.targetCommand, 'if [ "$1" = build ]; then exit 0; fi\nexit 9\n')
    yield* workflow.update(run, {
      agent: "env-builder",
      status: "completed",
      summary: "Test failing regression checks after a successful build.",
      artifacts: [{ kind: "targetCommand", path: prepared.paths.targetCommand }],
    })
    expect(yield* workflow.probe(run, "relevant")).toMatchObject({
      status: "tests_failed",
      build: { exitCode: 0 },
      tests: { exitCode: 9 },
    })
    yield* fs.writeFileString(prepared.paths.targetCommand, command)
    yield* workflow.update(run, {
      agent: "env-builder",
      status: "completed",
      summary: "Restore passing build and test checks.",
      artifacts: [{ kind: "targetCommand", path: prepared.paths.targetCommand }],
    })
    expect(yield* workflow.probe(run, "relevant")).toMatchObject({
      status: "direct",
      build: { exitCode: 0 },
      tests: { exitCode: 0 },
    })
    expect(yield* workflow.validate(run, "source")).toMatchObject({ status: "source_validated" })
    expect(yield* workflow.apply(run)).toMatchObject({ status: "applied" })
    const validated = yield* workflow.validate(run, "target")
    expect(validated.status).toBe("validated")
    if (validated.status !== "validated") return yield* Effect.die("Expected a direct patch")
    expect(yield* fs.readFile(validated.finalPatch)).toEqual(yield* fs.readFile(prepared.originalPatch))
    expect((yield* workflow.status(run)).artifacts.backport).toBeUndefined()
    yield* workflow.probe(run, "missing")
    yield* publish(prepared.workspaces.auditor, prepared.paths.tests, {
      "regression.js": "if ((await Bun.file('message.txt').text()).trim() !== 'the message') process.exit(1)\n",
    })
    const generated = `#!/bin/sh\nif [ "$1" = build ]; then exit 0; fi\nexec '${process.execPath.replaceAll("'", "'\\''")}' regression.js\n`
    yield* fs.writeFileString(prepared.paths.sourceCommand, generated)
    yield* fs.writeFileString(prepared.paths.targetCommand, generated)
    yield* workflow.update(run, {
      agent: "env-builder",
      status: "completed",
      summary: "Run the new regression test on both versions.",
      artifacts: (["sourceCommand", "targetCommand"] as const).map((kind) => ({
        kind,
        path: prepared.paths[kind],
      })),
    })
    expect(yield* workflow.probe(run, "missing")).toMatchObject({ status: "needs_tests" })
    yield* workflow.update(run, {
      agent: "auditor",
      status: "completed",
      summary: "Published the missing regression test.",
      artifacts: [{ kind: "tests", path: prepared.paths.tests }],
    })
    expect(yield* workflow.validate(run, "source")).toMatchObject({ status: "source_validated" })
    expect(yield* workflow.apply(run)).toMatchObject({ status: "applied" })
    expect(yield* workflow.validate(run, "target")).toMatchObject({ status: "validated" })
  }),
)
