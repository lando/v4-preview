import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import {
  assertLifecycleUninstallRefused,
  lifecycleContentionCommand,
} from "../../../scripts/install-lifecycle-journey-contention.ts";
import { prepareLifecycleDistribution } from "../../../scripts/install-lifecycle-journey-install.ts";
import {
  type LifecycleActions,
  LifecycleJourneyError,
  assertLifecycleRemoval,
  runLifecycle,
} from "../../../scripts/install-lifecycle-journey-runner.ts";
import { assertLifecycleExecutable } from "../../../scripts/install-lifecycle-journey-update.ts";
import { ensureCompiledCli } from "../_support/compiled-cli.ts";
import { runLifecycleChild } from "./install-lifecycle-support.ts";

const actionsFor = (failAt?: keyof LifecycleActions) => {
  const calls: string[] = [];
  const action = (id: keyof LifecycleActions) => async () => {
    calls.push(id);
    if (id === failAt) throw new LifecycleJourneyError(`Failure: ${id}`);
  };
  const actions: LifecycleActions = {
    preflight: action("preflight"),
    install: action("install"),
    replace: action("replace"),
    contention: action("contention"),
    setup: action("setup"),
    start: action("start"),
    functional: action("functional"),
    destroy: action("destroy"),
    uninstall: action("uninstall"),
    removal: action("removal"),
  };
  return { calls, actions };
};

describe("install lifecycle behavior", () => {
  test("passes only after app functionality and owned removal succeed", async () => {
    // Given a successful operational and cleanup surface.
    const fixture = actionsFor();
    // When the lifecycle is driven.
    const result = await runLifecycle(fixture.actions);
    // Then every phase is used, with removal after uninstall.
    expect(result.classification).toEqual({ outcome: "passed", exitCode: 0 });
    expect(fixture.calls).toEqual([
      "preflight",
      "install",
      "replace",
      "contention",
      "setup",
      "start",
      "functional",
      "destroy",
      "uninstall",
      "removal",
    ]);
  });

  test.each(["start", "functional"] as const)(
    "destroys a possibly running app after %s fails",
    async (phase) => {
      // Given an operational failure after setup.
      const fixture = actionsFor(phase);
      // When cleanup succeeds.
      const result = await runLifecycle(fixture.actions);
      // Then cleanup cannot erase the original failure.
      expect(result.classification.exitCode).toBe(1);
      expect(result.steps.find((step) => step.id === phase)?.exitCode).toBe(1);
      expect(fixture.calls.slice(-3)).toEqual(["destroy", "uninstall", "removal"]);
    },
  );

  test.each(["install", "replace", "contention", "setup"] as const)(
    "uninstalls partial installation after %s fails",
    async (phase) => {
      // Given installation or setup may have partially changed owned paths.
      const fixture = actionsFor(phase);
      // When the lifecycle fails early.
      const result = await runLifecycle(fixture.actions);
      // Then no app starts, but uninstall and removal are still attempted.
      expect(result.classification.exitCode).toBe(1);
      expect(fixture.calls).not.toContain("start");
      if (phase !== "setup") expect(fixture.calls).not.toContain("setup");
      expect(fixture.calls.slice(-2)).toEqual(["uninstall", "removal"]);
    },
  );

  test.each(["destroy", "uninstall", "removal"] as const)("fails when %s cleanup fails", async (phase) => {
    // Given functional operation but a cleanup failure.
    const fixture = actionsFor(phase);
    // When cleanup is driven.
    const result = await runLifecycle(fixture.actions);
    // Then later cleanup still runs and the journey fails.
    expect(result.classification.exitCode).toBe(1);
    expect(fixture.calls.slice(-3)).toEqual(["destroy", "uninstall", "removal"]);
  });

  test("does not install or delete anything after a rejected preflight", async () => {
    // Given a runner with an existing managed machine.
    const fixture = actionsFor("preflight");
    // When preflight rejects it.
    const result = await runLifecycle(fixture.actions);
    // Then no ownership is assumed and rejection is not a skip/pass.
    expect(fixture.calls).toEqual(["preflight"]);
    expect(result.classification.exitCode).toBe(1);
  });

  test("fails removal evidence when only the empty data root remains", async () => {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-leftover-"));
    try {
      const dataRoot = join(root, "data");
      await mkdir(dataRoot);
      await expect(assertLifecycleRemoval([join(root, "lando"), dataRoot], 0)).rejects.toThrow(
        LifecycleJourneyError,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("compiled uninstall refuses while config edit waits for its editor", async () => {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-contention-"));
    try {
      const binary = join(root, process.platform === "win32" ? "lando.exe" : "lando");
      await copyFile(await ensureCompiledCli(), binary);
      const userConfRoot = join(root, "conf");
      await mkdir(userConfRoot);
      const { exitCode, stdout, stderr } = await runLifecycleChild(lifecycleContentionCommand(binary), {
        HOME: root,
        USERPROFILE: root,
        LOCALAPPDATA: root,
        LANDO_USER_CONF_ROOT: userConfRoot,
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        LANDO_SHELL_PROFILE: join(root, ".profile"),
        LANDO_CONFIG__TELEMETRY__ENABLED: "0",
        PATH: root,
      });
      expect(exitCode, stderr || stdout).toBe(0);
      expect(() => assertLifecycleUninstallRefused(stdout)).not.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("installs the compiled release payload and records its ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-install-"));
    try {
      const source = await ensureCompiledCli();
      const version = (await runLifecycleChild([source, "--version"], {})).stdout.trim();
      const distribution = await prepareLifecycleDistribution(source, root, version);
      const directory = join(root, "bin");
      const env = {
        ...distribution.env,
        HOME: root,
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        LANDO_INSTALL_DIR: directory,
      };
      const result = await runLifecycleChild(distribution.argv, env);
      expect(result.exitCode, result.stderr).toBe(0);
      const installed = join(directory, process.platform === "win32" ? "lando.exe" : "lando");
      expect((await runLifecycleChild([installed, "--version"], env)).stdout.trim()).toBe(version);
      assertLifecycleExecutable(join(root, "data", "install", "record.json"), installed, distribution.sha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("rejects an artifact changed after the installer was rendered", async () => {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-checksum-"));
    const source = join(root, "payload");
    try {
      await writeFile(source, "original bytes");
      const distribution = await prepareLifecycleDistribution(source, root, "4.0.0-lifecycle.1");
      await writeFile(distribution.payload, "tampered bytes");
      const { exitCode, stderr } = await runLifecycleChild(distribution.argv, {
        ...distribution.env,
        HOME: root,
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_INSTALL_DIR: join(root, "bin"),
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("SHA-256 checksum mismatch");
      expect(
        await Bun.file(join(root, "bin", process.platform === "win32" ? "lando.exe" : "lando")).exists(),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const Workflow = Schema.Struct({
  on: Schema.Record(Schema.String, Schema.Unknown),
  permissions: Schema.Record(Schema.String, Schema.String),
  concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.Boolean }),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      if: Schema.String,
      "runs-on": Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      permissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      steps: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            run: Schema.optionalKey(Schema.String),
            uses: Schema.optionalKey(Schema.String),
            if: Schema.optionalKey(Schema.String),
            with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          }),
        ),
      ),
    }),
  ),
});

describe("trusted install lifecycle evidence workflow", () => {
  const workflowPath = resolve(import.meta.dirname, "../../../.github/workflows/install-lifecycle.yml");

  test("allows branch dispatch without issue write access and never admits pull requests", async () => {
    // Given the committed workflow contract.
    const workflow = Schema.decodeUnknownSync(Workflow)(Bun.YAML.parse(await Bun.file(workflowPath).text()));
    // When each job's trust condition is evaluated for event/ref combinations.
    for (const job of Object.values(workflow.jobs)) {
      const allowed = new Function(
        "github",
        "cancelled",
        `return (${job.if.replace(/^\$\{\{\s*|\s*\}\}$/gu, "")});`,
      );
      const canWrite = Object.values(job.permissions ?? {}).includes("write");
      for (const event of ["pull_request", "pull_request_target", "push", "schedule", "workflow_dispatch"]) {
        for (const [ref, refType] of [
          ["refs/heads/main", "branch"],
          ["refs/heads/feature", "branch"],
          ["refs/pull/7/merge", undefined],
          ["refs/tags/v4", "tag"],
        ] as const) {
          expect(allowed({ ref, ref_type: refType, event_name: event }, () => false)).toBe(
            (ref === "refs/heads/main" && event === "schedule") ||
              (!canWrite && event === "workflow_dispatch" && refType === "branch"),
          );
        }
      }
    }
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  });

  test("runs precisely the Ubuntu 24.04 linux-x64 cell with required evidence", async () => {
    // Given the committed workflow.
    const workflow = Schema.decodeUnknownSync(Workflow)(Bun.YAML.parse(await Bun.file(workflowPath).text()));
    // When lifecycle jobs are selected.
    const jobs = Object.entries(workflow.jobs).filter(([name]) => name.startsWith("install-lifecycle-"));
    // Then the Linux cell drives the real script and requires evidence even on failure.
    expect(jobs.map(([name, job]) => [name, job["runs-on"]])).toEqual([
      ["install-lifecycle-linux-x64", "ubuntu-24.04"],
    ]);
    for (const [, job] of jobs) {
      expect(
        job.steps?.some((step) => step.run?.includes("scripts/install-lifecycle-journey.ts --binary")),
      ).toBe(true);
      expect(job.steps?.find((step) => step.uses?.startsWith("actions/upload-artifact@"))).toMatchObject({
        if: "always()",
        with: { "if-no-files-found": "error" },
      });
      expect(job.steps?.some((step) => step.run?.includes("poweroff"))).toBe(false);
    }
  });
});
