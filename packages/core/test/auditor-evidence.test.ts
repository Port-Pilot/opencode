import { expect, test } from "bun:test"
import { AuditorEvidence } from "@opencode/core/plugin/backport/auditor-evidence"

test("normalizes language-neutral case IDs and assertion outcomes without JUnit", () => {
  expect(
    AuditorEvidence.readJSON(`{"cases":[
      {"id":"TestParser/empty input","outcome":"assertion_failure"},
      {"id":"TestParser/valid input","outcome":"passed"},
      {"id":"build/fixtures","outcome":"error"},
      {"id":"TestParser/network","outcome":"skipped"}
    ]}`),
  ).toEqual([
    { id: "TestParser/empty input", outcome: "failed" },
    { id: "TestParser/valid input", outcome: "passed" },
    { id: "build/fixtures", outcome: "error" },
    { id: "TestParser/network", outcome: "skipped" },
  ])
})

test("rejects malformed, case-less, duplicate, and ambiguous JSON results", () => {
  for (const input of [
    "{",
    '{"exitCode":1}',
    '{"cases":[]}',
    '{"cases":[{"id":" ","outcome":"passed"}]}',
    '{"cases":[{"id":"test","outcome":"failed"}]}',
    '{"cases":[{"id":"test","outcome":"passed"},{"id":"test","outcome":"assertion_failure"}]}',
  ]) {
    expect(AuditorEvidence.readJSON(input)).toBeUndefined()
  }
})

test("reads case-level JUnit evidence, including self-closing cases and escaped identifiers", () => {
  expect(
    AuditorEvidence.readJUnit(`<?xml version="1.0"?>
<testsuites><testsuite>
  <testcase classname="Example" name="passes[x&amp;y]"/>
  <testcase classname="Example" name="fails"><failure message="assertion failed"/></testcase>
  <testcase name="error"><error>fixture failed</error></testcase>
  <testcase name="runtime"><failure type="TypeError"/></testcase>
  <testcase name="skipped"><skipped/></testcase>
</testsuite></testsuites>`),
  ).toEqual([
    { id: "Example#passes[x&y]", outcome: "passed" },
    { id: "Example#fails", outcome: "failed" },
    { id: "error", outcome: "error" },
    { id: "runtime", outcome: "error" },
    { id: "skipped", outcome: "skipped" },
  ])
})

test("rejects incomplete, duplicate, and suite-level error reports", () => {
  for (const xml of [
    '<testsuite><testcase name="case"/>',
    '<testsuite><testcase name="case"/><testcase name="case"/></testsuite>',
    '<testsuite><error/><testcase name="case"/></testsuite>',
  ]) {
    expect(AuditorEvidence.readJUnit(xml)).toBeUndefined()
  }
})

test("accepts assertion failure only when the expected case ran and no errors or skips were reported", () => {
  const failure = [{ id: "test", outcome: "failed" }] as const
  expect(AuditorEvidence.accepted("source-before", 1, ["test"], failure).accepted).toBe(true)
  expect(AuditorEvidence.accepted("source-before", 0, ["test"], failure).accepted).toBe(false)
  expect(AuditorEvidence.accepted("source-before", null, ["test"], failure).accepted).toBe(false)
  expect(AuditorEvidence.accepted("source-before", 1, ["other"], failure)).toEqual({
    accepted: false,
    missing: ["other"],
  })
  for (const outcome of ["error", "skipped"] as const) {
    expect(
      AuditorEvidence.accepted("target-before", 1, ["test"], [...failure, { id: "other", outcome }]).accepted,
    ).toBe(false)
  }
  expect(AuditorEvidence.accepted("target", 0, ["test"], failure).accepted).toBe(false)
  expect(AuditorEvidence.accepted("target", 0, ["test"], [{ id: "test", outcome: "passed" }]).accepted).toBe(true)
})

test("only admits new conventional test paths and rejects case-insensitive collisions", () => {
  const suite = { expected: ["case"], rationale: "Check the observed regression." }
  expect(
    AuditorEvidence.checkSuite({ ...suite, files: [{ path: "tests/regression.py", content: "" }] }),
  ).toBeUndefined()
  for (const path of ["src/main.py", "../tests/main.py", ".git/tests/a.py", "tests/../src/main.py", "tests/CON.py"]) {
    expect(AuditorEvidence.checkSuite({ ...suite, files: [{ path, content: "" }] })).toContain("Not a supported")
  }
  expect(
    AuditorEvidence.checkSuite({
      ...suite,
      files: [
        { path: "tests/regression.py", content: "" },
        { path: "Tests/Regression.py", content: "" },
      ],
    }),
  ).toContain("Conflicting")
})
