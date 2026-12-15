import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { createAgentRepository, parseCases, selectCases, verifyPatch } from "../src/backport-bench"

test("selects only the ten Java/Maven benchmark cases and respects position and count", async () => {
  const input = await Bun.file(path.resolve(import.meta.dir, "../../../selected_30_backportbench_sample.jsonl")).text()
  const java = selectCases(parseCases(input), 1, 10)
  expect(java).toHaveLength(10)
  expect(java.map((item) => item.line_no)).toEqual([1237, 1084, 700, 823, 993, 994, 961, 959, 795, 966])
  expect(selectCases(parseCases(input), 3, 2).map((item) => item.line_no)).toEqual([700, 823])
  expect(() => selectCases(parseCases(input), 10, 2)).toThrow("only 10")
})

test("applies an exported patch to a fresh target and independently verifies it", async () => {
  const dir = await mkdtemp("/tmp/opencode/backport-bench-test-")
  try {
    const source = path.join(dir, "source")
    const isolated = path.join(dir, "isolated.git")
    const agent = path.join(dir, "agent-repo")
    const evaluation = path.join(dir, "evaluation")
    const patch = path.join(dir, "fix.patch")
    await Bun.$`git init ${source}`.quiet()
    await Bun.$`git -C ${source} -c user.name=Bench -c user.email=bench@example.com commit --allow-empty -m root`.quiet()
    await Bun.write(
      path.join(source, "Example.java"),
      'class Example { public static void main(String[] args) { System.out.println("broken"); } }\n',
    )
    await Bun.$`git -C ${source} add Example.java`.quiet()
    await Bun.$`git -C ${source} -c user.name=Bench -c user.email=bench@example.com commit -m target`.quiet()
    const targetBefore = (await Bun.$`git -C ${source} rev-parse HEAD`.quiet().text()).trim()
    await Bun.write(
      path.join(source, "Example.java"),
      'class Example { public static void main(String[] args) { System.out.println("fixed"); } }\n',
    )
    await Bun.$`git -C ${source} -c user.name=Bench -c user.email=bench@example.com commit -am gold`.quiet()
    const gold = (await Bun.$`git -C ${source} rev-parse HEAD`.quiet().text()).trim()
    await Bun.write(patch, await Bun.$`git -C ${source} diff --binary ${targetBefore} ${gold}`.quiet().text())
    expect(await createAgentRepository({ cached: source, isolated, agent, source: targetBefore, gold })).toBe(
      targetBefore,
    )
    expect((await Bun.$`git -C ${agent} cat-file -e ${`${gold}^{commit}`}`.quiet().nothrow()).exitCode).not.toBe(0)
    expect(
      await verifyPatch({
        isolated,
        cached: source,
        targetBefore,
        gold,
        patch,
        evaluation,
        verify: [
          process.execPath,
          "-e",
          'if (!(await Bun.file("Example.java").text()).includes(\'"fixed"\')) process.exit(1)',
        ],
        logs: dir,
      }),
    ).toBe(true)
    expect(await Bun.file(path.join(evaluation, "Example.java")).text()).toContain("fixed")
    expect(await Bun.file(path.join(dir, "verify.log")).exists()).toBe(true)
    const artifacts = path.join(agent, ".patches")
    await Bun.write(
      path.join(artifacts, "auto_env/target/environment.patch"),
      "diff --git a/environment.txt b/environment.txt\nnew file mode 100644\n--- /dev/null\n+++ b/environment.txt\n@@ -0,0 +1 @@\n+ready\n",
    )
    await Bun.write(
      path.join(artifacts, "auto_auditor/test_cases.patch"),
      "diff --git a/regression.txt b/regression.txt\nnew file mode 100644\n--- /dev/null\n+++ b/regression.txt\n@@ -0,0 +1 @@\n+tested\n",
    )
    await Bun.write(
      path.join(artifacts, "auto_env/target/docker_command.sh"),
      `#!/bin/sh\nexec '${process.execPath}' -e 'if (!(await Bun.file("environment.txt").exists()) || !(await Bun.file("regression.txt").exists())) process.exit(1)'\n`,
    )
    expect(
      await verifyPatch({
        isolated,
        cached: source,
        targetBefore,
        gold,
        patch,
        evaluation: path.join(dir, "agent-evaluation"),
        verify: "agent",
        agent,
        logs: dir,
      }),
    ).toBe(true)
    const invalid = path.join(dir, "invalid.patch")
    await Bun.write(invalid, "not a Git patch\n")
    expect(
      verifyPatch({
        isolated,
        cached: source,
        targetBefore,
        gold,
        patch: invalid,
        evaluation: path.join(dir, "invalid-evaluation"),
        verify: [process.execPath, "-e", "process.exit(0)"],
        logs: dir,
      }),
    ).rejects.toThrow("git apply failed")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
