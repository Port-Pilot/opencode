export * as AuditorEvidence from "./auditor-evidence.js"

import type { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema } from "effect"
import { Parser } from "htmlparser2"
import path from "node:path"

export const Stage = Schema.Literals(["source", "target-before"])
export const Version = Schema.Literals(["source-before", "source-after", "target-before", "target"])
const Identifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
export const Suite = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
      content: Schema.String.check(Schema.isMaxLength(256_000)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  expected: Schema.Array(Identifier).check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  rationale: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
})
export const decodeSuite = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ ...Suite.fields, sourceStamp: Schema.optionalKey(Schema.String) })),
)
const Outcome = Schema.Literals(["passed", "failed", "error", "skipped"])
const ReportCase = Schema.Struct({
  id: Identifier,
  outcome: Schema.Literals(["passed", "assertion_failure", "error", "skipped"]),
})
const decodeReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ cases: Schema.Array(ReportCase).check(Schema.isMinLength(1)) })),
)
const assertionType = /assert|comparisonfailure|expectationfailed/i
export const Check = Schema.Struct({
  phase: Version,
  command: Schema.Array(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  diagnostics: Schema.String,
  cases: Schema.Array(Schema.Struct({ id: Identifier, outcome: Outcome })),
  missing: Schema.Array(Identifier),
  accepted: Schema.Boolean,
  evidence: Schema.String,
  reportFormat: Schema.optionalKey(Schema.Literals(["json", "junit"])),
})

/** Normalize runner-independent JSON to the same case outcomes as the optional JUnit adapter. */
export function readJSON(text: string): (typeof Check.Type)["cases"] | undefined {
  const report = Option.getOrUndefined(decodeReport(text))
  if (!report || !validIDs(report.cases)) return undefined
  return report.cases.map((test) => ({
    id: test.id,
    outcome: test.outcome === "assertion_failure" ? "failed" : test.outcome,
  }))
}

function validIDs(cases: readonly { readonly id: string }[]) {
  return cases.every((test) => test.id.trim()) && new Set(cases.map((test) => test.id)).size === cases.length
}

export function checkSuite(suite: typeof Suite.Type) {
  const files = new Set<string>()
  for (const file of suite.files) {
    const parts = file.path.split("/")
    const basename = parts.at(-1) ?? ""
    if (
      parts.some(
        (part) =>
          !/^[a-z0-9_][a-z0-9_.-]*$/i.test(part) ||
          part.endsWith(".") ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      ) ||
      !(
        parts.slice(0, -1).some((part) => /^(t|tests?|testing|__tests__|testdata|specs?)$/i.test(part)) ||
        /^(test_.*|.*[_.-](test|spec)|Test[A-Z].*|.*Tests?)\.[a-z0-9]+$/.test(basename)
      )
    )
      return `Not a supported new test or fixture path: ${file.path}`
    const key = file.path.toLowerCase()
    if (files.has(key) || [...files].some((other) => key.startsWith(`${other}/`) || other.startsWith(`${key}/`)))
      return `Conflicting test paths: ${file.path}`
    files.add(key)
  }
  if (new Set(suite.expected).size !== suite.expected.length) return "Expected test identifiers must be unique"
}

/** Preflight every new test path against the assembled checkout before writing any files. */
export const writeSuite = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  worktree: string,
  suite: typeof Suite.Type,
  indexed: readonly string[],
) {
  const issue = checkSuite(suite)
  if (issue) return yield* Effect.fail(new Error(issue))
  const root = yield* fs.realPath(worktree)
  for (const file of suite.files) {
    const key = file.path.toLowerCase()
    if (indexed.some((entry) => entry === key || entry.startsWith(`${key}/`) || key.startsWith(`${entry}/`)))
      return yield* Effect.fail(new Error(`Suite would replace a tracked path: ${file.path}`))
    const target = path.join(root, file.path)
    for (let parent = path.dirname(target); parent !== root; parent = path.dirname(parent)) {
      if (!(yield* fs.exists(parent))) continue
      if ((yield* fs.realPath(parent)) !== parent || !(yield* fs.isDir(parent)))
        return yield* Effect.fail(new Error(`Suite path crosses a symlink or non-directory: ${file.path}`))
    }
    if (yield* fs.exists(target)) return yield* Effect.fail(new Error(`Suite would overwrite ${file.path}`))
  }
  yield* Effect.forEach(suite.files, (file) =>
    fs
      .ensureDir(path.dirname(path.join(root, file.path)))
      .pipe(Effect.andThen(fs.writeFileString(path.join(root, file.path), file.content, { flag: "wx" }))),
  )
})

/** Read test cases, not just suite totals. Reject malformed, ambiguous, or suite-level failure reports. */
export function readJUnit(xml: string) {
  const cases: Array<(typeof Check.Type)["cases"][number]> = []
  const stack: string[] = []
  let invalid = false
  let roots = 0
  let active: { id: string; outcome: typeof Outcome.Type } | undefined
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        const parent = stack.at(-1)
        stack.push(name)
        if (!parent && (++roots > 1 || (name !== "testsuite" && name !== "testsuites"))) invalid = true
        if (name === "testcase") {
          if (parent !== "testsuite" || !attributes.name?.trim() || active) invalid = true
          active = {
            id: attributes.classname ? `${attributes.classname}#${attributes.name}` : (attributes.name ?? ""),
            outcome: "passed",
          }
          if (active.id.length > 512) invalid = true
        }
        if (name !== "failure" && name !== "error" && name !== "skipped") return
        if (!active || parent !== "testcase" || active.outcome !== "passed") {
          invalid = true
          return
        }
        if (name !== "failure") {
          active.outcome = name
          return
        }
        // Some runners emit runtime exceptions under <failure>. If a type is available, require assertion evidence.
        active.outcome = attributes.type && !assertionType.test(attributes.type) ? "error" : "failed"
      },
      onclosetag(name, implied) {
        const opened = stack.pop()
        // htmlparser2 marks explicit XML self-closing tags as implied closes too.
        const selfClosing = xml[parser.endIndex - 1] === "/" && xml.startsWith(`<${name}`, parser.startIndex)
        if (opened !== name || (implied && !selfClosing)) invalid = true
        if (name === "testcase" && active) {
          cases.push(active)
          active = undefined
        }
      },
      onprocessinginstruction(name) {
        if (name !== "?xml") invalid = true
      },
      ontext(text) {
        if (!stack.length && text.trim()) invalid = true
      },
    },
    { xmlMode: true },
  )
  parser.end(xml)
  if (invalid || roots !== 1 || !cases.length || !validIDs(cases)) return undefined
  return cases
}

export function accepted(
  phase: typeof Version.Type,
  exitCode: number | null,
  expected: readonly string[],
  cases: (typeof Check.Type)["cases"],
) {
  const observed = new Map(cases.map((item) => [item.id, item.outcome]))
  const missing = expected.filter((id) => !observed.has(id))
  const before = phase === "source-before" || phase === "target-before"
  return {
    missing,
    accepted:
      exitCode !== null &&
      !missing.length &&
      !cases.some((item) => item.outcome === "error" || item.outcome === "skipped") &&
      (before
        ? exitCode > 0 && expected.some((id) => observed.get(id) === "failed")
        : exitCode === 0 && cases.every((item) => item.outcome === "passed")),
  }
}
