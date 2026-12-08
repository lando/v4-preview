import { expect, it } from "bun:test";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { WorkflowInspection } from "../src/schema.ts";
import { repository, validWorkflow } from "./fixtures.ts";

const binary = process.env.LANDO_ACTIONS_TEST_BINARY;
const envelope = Schema.Struct({ ok: Schema.Boolean, result: WorkflowInspection });

it.skipIf(binary === undefined)(
  "links and inspects through an explicit real Lando binary with isolated roots",
  async () => {
    if (binary === undefined) return;
    await using repo = await repository({
      "ci.yml": `${validWorkflow.replace("runs-on: ubuntu-latest", "runs-on: &runner ubuntu-latest")}  lint:\n    runs-on: *runner\n    steps:\n      - run: echo lint\n`,
      "bad.yml": "on: [",
      "missing.yml": "on: push\nname: *missing\njobs: {}\n",
      "over-limit.yml": [
        "name: &name demo",
        "on: push",
        "env:",
        ...Array.from({ length: 1001 }, (_, i) => `  key${i}: *name`),
        "jobs: {}",
        "",
      ].join("\n"),
    });
    const env = {
      ...process.env,
      LANDO_USER_CONF_ROOT: join(repo.root, "conf"),
      LANDO_USER_DATA_ROOT: join(repo.root, "data"),
      LANDO_USER_CACHE_ROOT: join(repo.root, "cache"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(repo.root, "system"),
    };
    const build = Bun.spawn([process.execPath, "run", "build:artifact"], {
      cwd: resolve(import.meta.dir, ".."),
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [buildOutput, buildError, buildExit] = await Promise.all([
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
      build.exited,
    ]);
    expect(buildExit, `${buildOutput}\n${buildError}`).toBe(0);
    const run = async (args: readonly string[]) => {
      const child = Bun.spawn([resolve(binary), ...args], {
        cwd: repo.root,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    const link = await run(["meta:plugin:link", resolve(import.meta.dir, "../dist"), "--format=json"]);
    expect(link.exitCode).toBe(0);
    const help = await run(["github-actions:list", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("\n  lando github-actions:list\n");
    expect(help.stdout).toContain(
      "--root <value> Repository directory (defaults to invocation working directory).",
    );
    expect(help.stdout).toContain(
      "--workflow <value> Exact .github/workflows/<filename>.yml or .yaml path; no glob patterns.",
    );
    expect(help.stdout).toContain("--json [fields]");
    expect(help.stdout).not.toContain("\n  --json");
    expect(help.stdout).not.toContain("$ lando");
    const inspected = await run(["github-actions:list", "--format=json"]);
    expect(inspected.exitCode).toBe(0);
    const result = Schema.decodeUnknownSync(envelope)(JSON.parse(inspected.stdout));
    expect(result.ok).toBe(true);
    expect(result.result.summary).toEqual({ discovered: 4, inspected: 1, failed: 3, uninspected: 0 });
    expect(
      result.result.workflows
        .find(({ status }) => status === "inspected")
        ?.jobs.map(({ id, runnerLabels }) => ({ id, runnerLabels })),
    ).toEqual([
      { id: "build", runnerLabels: ["ubuntu-latest"] },
      { id: "lint", runnerLabels: ["ubuntu-latest"] },
    ]);
    expect(
      result.result.workflows
        .flatMap(({ diagnostics }) => diagnostics)
        .map(({ code, source }) => ({
          code,
          source,
        })),
    ).toEqual([
      { code: "yaml-syntax", source: { workflow: ".github/workflows/bad.yml", line: 1, column: 6 } },
      {
        code: "yaml-alias-unresolved",
        source: { workflow: ".github/workflows/missing.yml", line: 2, column: 7 },
      },
      {
        code: "yaml-expansion-limit",
        source: { workflow: ".github/workflows/over-limit.yml", line: 1004, column: 12 },
      },
    ]);
    expect(inspected.stdout).not.toContain("PRIVATE_SCRIPT");
    const failure = await run(["github-actions:list", "--workflow=../bad.yml", "--format=json"]);
    expect(failure.exitCode).not.toBe(0);
    expect(JSON.parse(failure.stdout)).toMatchObject({
      ok: false,
      error: {
        _tag: "GithubActionsWorkflowError",
        message: "GitHub Actions inspection could not start.",
        reason: "invalid-workflow",
      },
    });
  },
  30_000,
);
