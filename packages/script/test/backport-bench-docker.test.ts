import { expect, test } from "bun:test"
import path from "node:path"
import { benchmarkInputs, benchmarkResults } from "../src/backport-bench-docker"
import { parseCases, selectCases } from "../src/backport-bench"

test("prepares the official image and implementation patch for selected cases", async () => {
  const text = await Bun.file(path.resolve(import.meta.dir, "../../../selected_30_backportbench_sample.jsonl")).text()
  const inputs = benchmarkInputs(selectCases(parseCases(text), 1, 2), "/tmp/opencode/run")
  expect(inputs).toEqual([
    {
      instance: "uaa_1237",
      image: "backportbench/uaa:1237",
      patch: "/tmp/opencode/run/1237-uaa/agent-repo/.patches/orchestrator/backport.patch",
    },
    {
      instance: "tomcat_1084",
      image: "backportbench/tomcat:1084",
      patch: "/tmp/opencode/run/1084-tomcat/agent-repo/.patches/orchestrator/backport.patch",
    },
  ])
  expect(
    benchmarkResults(inputs, {
      backport_success: ["uaa_1237"],
      only_p2p_fail: ["tomcat_1084"],
      only_f2p_fail: [],
      both_fail: [],
      empty_num: 0,
      apply_fail_num: 0,
    }).map((result) => result.status),
  ).toEqual(["benchmark-passed", "p2p-failed"])
  expect(
    benchmarkResults(inputs, {
      backport_success: [],
      only_p2p_fail: [],
      only_f2p_fail: [],
      both_fail: [],
      empty_num: 0,
      apply_fail_num: 1,
    }).map((result) => result.status),
  ).toEqual(["unclassified", "unclassified"])
})
