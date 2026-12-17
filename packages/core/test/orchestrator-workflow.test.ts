import { $ } from "bun"
import { describe, expect } from "bun:test"
import { OrchestratorWorkflow } from "@opencode/core/plugin/backport/orchestrator-workflow"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { chmod } from "node:fs/promises"
import path from "node:path"
import { withEnv } from "./fixture/env"
import { git, initGit } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([AppProcess.node, FSUtil.node])))
const imageID = `sha256:${"a".repeat(64)}`

const fixture = Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  const fs = yield* FSUtil.Service
  const processes = yield* AppProcess.Service
  const repo = path.join(dir.path, "repo")
  yield* Effect.promise(async () => {
    await initGit(repo)
    await Bun.write(path.join(repo, "message.txt"), "misspelled\n")
    await git(repo, "add", "message.txt")
    await git(repo, "commit", "-m", "Before fix")
  })
  const before = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(repo).text())).trim()
  yield* Effect.promise(async () => {
    await Bun.write(path.join(repo, "message.txt"), "corrected\n")
    await git(repo, "commit", "-am", "Fix spelling")
  })
  const after = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(repo).text())).trim()
  const docker = path.join(dir.path, "docker")
  yield* Effect.promise(async () => {
    await Bun.write(
      docker,
      `#!/bin/sh
case "$1" in
  image)
    if [ "$5" = fixture:missing ] && [ ! -f "$0.pulled" ]; then
      printf '%s\\n' 'Error response from daemon: No such image: fixture:missing' >&2
      exit 1
    fi
    printf '%s\\n' '${imageID}'
    exit ;;
  pull)
    [ "$2" = fixture:missing ] || exit 31
    printf '%s\\n' "$2" >> "$0.pulled"
    exit ;;
  rm) exit ;;
  run) shift ;;
  *) exit 25 ;;
esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mount)
      mount=\${2#type=bind,src=}
      cd "\${mount%,dst=/checkout}" || exit 26
      shift ;;
    --env)
      export "$2"
      shift ;;
    --entrypoint)
      [ "$3" = '${imageID}' ] || exit 27
      grep -qx 'corrected' message.txt || exit 28
      case "$2" in
        fixture-build) exit ;;
        fixture-test)
          [ -f tests/message.test.js ] || exit 29
          printf '%s\\n' '{"cases":[{"id":"message","outcome":"passed"}]}' > "$OPENCODE_AUDITOR_RESULT"
          exit ;;
        missing-report) exit ;;
      esac ;;
  esac
  shift
done
exit 30
`,
    )
    await chmod(docker, 0o755)
  })
  return {
    fs,
    repo,
    before,
    after,
    run: path.join(dir.path, "run"),
    bin: dir.path,
    workflow: OrchestratorWorkflow.make(processes, fs),
  }
})

// The Docker CLI fixture is a POSIX executable. Git and the workflow run normally.
describe.skipIf(process.platform === "win32")("supplied-image backport", () => {
  it.live("pulls a missing image once and exports only the validated backport", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* withEnv({ PATH: `${f.bin}${path.delimiter}${process.env.PATH}` }, () =>
        Effect.gen(function* () {
          const prepared = yield* f.workflow.prepare(f.run, {
            repository: f.repo,
            sourceAfter: f.after,
            target: f.before,
            image: { name: "fixture:missing", id: imageID },
            build: ["fixture-build"],
          })
          expect(prepared.sourceBefore).toBe(f.before)
          expect(yield* f.workflow.apply(f.run)).toMatchObject({ status: "applied" })
          expect(yield* f.workflow.validate(f.run, () => Effect.void, true)).toMatchObject({ status: "build_passed" })
          expect((yield* f.workflow.status(f.run)).finalPatch).toBeUndefined()
          const suite = {
            files: [{ path: "tests/message.test.js", content: "/* Test fixture */\n" }],
            rationale: "Check the patched message.",
            expected: ["message"],
          }
          yield* f.workflow.submit(f.run, { ...suite, command: ["missing-report"] })
          expect(yield* f.workflow.validate(f.run, () => Effect.void, false)).toMatchObject({ status: "needs_review" })
          yield* f.workflow.submit(f.run, { ...suite, command: ["fixture-test"] })
          const checked = yield* f.workflow.validate(f.run, () => Effect.void, false)
          expect(checked).toMatchObject({ status: "validated", check: { accepted: true, phase: "target" } })
          if (checked.status !== "validated") return
          expect(yield* f.fs.readFileString(checked.finalPatch)).not.toContain("tests/message.test.js")
          const attempt = path.dirname(checked.evidence)
          expect(yield* f.fs.exists(path.join(attempt, "checkout"))).toBe(false)
          expect(yield* f.fs.exists(path.join(attempt, "results.json"))).toBe(true)
          expect(yield* f.fs.readFileString(path.join(attempt, "tests.patch"))).toContain("tests/message.test.js")
          expect(yield* f.fs.readFileString(path.join(f.bin, "docker.pulled"))).toBe("fixture:missing\n")
          yield* f.workflow.apply(f.run)
          expect(yield* f.fs.exists(checked.finalPatch)).toBe(false)
        }),
      )
    }),
  )

  it.live("rejects a mismatched local image ID", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* withEnv({ PATH: `${f.bin}${path.delimiter}${process.env.PATH}` }, () =>
        Effect.gen(function* () {
          yield* f.workflow.prepare(f.run, {
            repository: f.repo,
            sourceAfter: f.after,
            target: f.before,
            image: { name: "fixture:test", id: `sha256:${"b".repeat(64)}` },
            build: ["fixture-build"],
          })
          yield* f.workflow.apply(f.run)
          const error = yield* f.workflow.validate(f.run, () => Effect.void, true).pipe(Effect.flip)
          expect(error.message).toContain("Docker image ID mismatch")
        }),
      )
    }),
  )
})
