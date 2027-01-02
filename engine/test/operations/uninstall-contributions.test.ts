import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { HostChangeId, type HostUninstallStep, UninstallStepResult } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import {
  contributedStepId,
  contributionBlocksUserDataRoot,
} from "../../src/operations/uninstall-contributions.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import {
  makeDarwinDefaultUninstallRoots,
  makeUninstallRoots,
  sandboxUninstallOptions,
} from "./uninstall-support.ts";

const runUninstall = (
  options: Parameters<typeof uninstall>[0],
  maintainers: ReadonlyArray<HostMaintenanceContribution> = [],
) =>
  uninstall(options).pipe(
    Effect.provide(PrivateFileAccessService.layer),
    Effect.provide(
      Layer.succeed(
        HostMaintenanceRegistry,
        HostMaintenanceRegistry.of({
          maintainers: maintainers.map((maintainer) => ({ ...maintainer, pluginId: "@lando/test" })),
        }),
      ),
    ),
  );

const ownedStep = (id: string, overrides: Partial<HostUninstallStep> = {}): HostUninstallStep => ({
  id,
  label: id,
  target: `/tmp/${id}`,
  destructive: true,
  status: "owned",
  detail: `remove ${id}`,
  ...overrides,
});

describe("host uninstall contributions", () => {
  test("contributionBlocksUserDataRoot treats any non-completed owned outcome as blocking", () => {
    expect(contributionBlocksUserDataRoot("owned", "completed")).toBe(false);
    expect(contributionBlocksUserDataRoot("owned", "failed")).toBe(true);
    expect(contributionBlocksUserDataRoot("owned", "manual")).toBe(true);
    expect(contributionBlocksUserDataRoot("owned", "skipped")).toBe(true);
    expect(contributionBlocksUserDataRoot("skipped", "skipped")).toBe(false);
    expect(contributionBlocksUserDataRoot("manual", "manual")).toBe(false);
  });

  test("plans composite step ids in registry order between running-apps and global-app-state", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-order-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files", { preserveOnKeepData: true })]),
          execute: () => Effect.succeed({ outcome: "completed" }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { dryRun: true, purge: true }), [
          maintainer,
          { ...maintainer, id: "another-helper" },
        ]),
      );
      const ids = result.steps.map((step) => step.id);
      const expected = [
        "running-apps",
        "fake-helper:unit-files",
        "another-helper:unit-files",
        "global-app-state",
        "user-data-root",
      ];
      expect(ids.filter((id) => expected.includes(id))).toEqual(expected);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("preserveOnKeepData skips without calling execute", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-keep-");
    let executeCalls = 0;
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files", { preserveOnKeepData: true })]),
          execute: () => {
            executeCalls += 1;
            return Effect.succeed({ outcome: "completed" });
          },
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, keepData: true }), [maintainer]),
      );
      const step = result.steps.find((entry) => entry.id === contributedStepId("fake-helper", "unit-files"));
      expect(step).toMatchObject({ status: "skipped", outcome: "skipped" });
      expect(executeCalls).toBe(0);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("executes owned contributions without generic remove of the step target", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-exec-");
    const marker = join(roots.root, "marker");
    const removed: string[] = [];
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      writeFileSync(marker, "keep");
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () =>
            Effect.succeed([
              ownedStep("unit-files", {
                target: marker,
                detail: "owned marker",
              }),
            ]),
          execute: () => {
            // Contribution owns mutation; generic remove must not touch the target.
            return Effect.succeed({ outcome: "completed" });
          },
        },
      };
      const result = await Effect.runPromise(
        runUninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            remove: async (path) => {
              removed.push(path);
            },
          }),
          [maintainer],
        ),
      );
      expect(result.steps.find((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toMatchObject(
        {
          outcome: "completed",
        },
      );
      expect(removed).not.toContain(marker);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("runs a step's declared change through the uninstall's session, and nothing else", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-run-");
    const elevated: Array<ReadonlyArray<string>> = [];
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      const change = {
        id: HostChangeId.make("test:remove-units"),
        owner: "@lando/test",
        stage: "proxy",
        summary: "Remove the units",
        reason: "Tests.",
        consent: "standard",
        persistent: false,
        requirement: "recommended",
        steps: [
          {
            id: "remove",
            summary: "remove",
            argv: ["/bin/true", "remove"],
            privileged: true,
            when: "always",
          },
        ],
        undo: { _tag: "none", detail: "none" },
      } as const;
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files", { change })]),
          execute: ({ run }) =>
            Effect.gen(function* () {
              if (run === undefined) return { outcome: "failed" as const, error: "missing runner" };
              const undeclared = yield* Effect.result(run.run("other"));
              const declared = yield* Effect.result(run.run("remove"));
              return undeclared._tag === "Failure" && declared._tag === "Success"
                ? { outcome: "completed" as const }
                : { outcome: "failed" as const, error: "the runner ran an undeclared step" };
            }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            elevate: async (command) => {
              elevated.push(command);
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          }),
          [maintainer],
        ),
      );
      expect(result.failed).toBe(false);
      expect(elevated).toEqual([["/bin/true", "remove"]]);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  for (const [layout, makeRoots] of [
    ["separate roots", () => makeUninstallRoots("lando-uninstall-contrib-block-")],
    ["macOS default roots", () => makeDarwinDefaultUninstallRoots("lando-uninstall-contrib-block-darwin-")],
  ] as const) {
    test(`owned contribution failure blocks user-data-root deletion with ${layout}`, async () => {
      const roots = makeRoots();
      try {
        mkdirSync(roots.userDataRoot, { recursive: true });
        writeFileSync(join(roots.userDataRoot, "evidence.txt"), "keep-me");
        const maintainer: HostMaintenanceContribution = {
          id: "fake-helper",
          uninstall: {
            plan: () => Effect.succeed([ownedStep("unit-files")]),
            execute: () => Effect.succeed({ outcome: "failed", error: "helper refused" }),
          },
        };
        const result = await Effect.runPromise(
          runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [maintainer]),
        );
        expect(result.failed).toBe(true);
        expect(
          result.steps.find((s) => s.id === contributedStepId("fake-helper", "unit-files")),
        ).toMatchObject({
          outcome: "failed",
        });
        expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
          status: "owned",
          outcome: "failed",
        });
        expect(existsSync(join(roots.userDataRoot, "evidence.txt"))).toBe(true);
        expect(result.reportPath).toBeDefined();
        const report = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ status: Schema.Literal("failed"), steps: Schema.Array(UninstallStepResult) }),
          ),
        )(readFileSync(join(roots.userDataRoot, "uninstall", "report.json"), "utf8"));
        expect(result.steps).toEqual(report.steps);
      } finally {
        rmSync(roots.root, { recursive: true, force: true });
      }
    });
  }

  test("ownership loss on an originally owned contribution blocks user-data-root deletion", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-loss-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      writeFileSync(join(roots.userDataRoot, "evidence.txt"), "keep-me");
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files")]),
          execute: () =>
            Effect.succeed({
              outcome: "manual",
              detail: "no longer owned",
              status: "user-owned",
              id: "foreign",
            }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [maintainer]),
      );
      expect(result.failed).toBe(true);
      expect(result.reportPath).toBeDefined();
      expect(result.steps.find((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toMatchObject(
        {
          status: "owned",
          outcome: "manual",
        },
      );
      expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
        status: "owned",
        outcome: "failed",
      });
      expect(existsSync(join(roots.userDataRoot, "evidence.txt"))).toBe(true);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test.each([
    { collision: "reserved built-in", steps: ["runtime-service"], target: "fake-helper:runtime-service" },
    {
      collision: "duplicate composite",
      steps: ["unit-files", "unit-files"],
      target: "fake-helper:unit-files",
    },
  ])("rejects $collision step ids before execution", async ({ steps, target }) => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-conflict-");
    try {
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed(steps.map(ownedStep)),
          execute: () => Effect.die("Colliding steps must not execute"),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [maintainer]),
      );
      expect(result.failed).toBe(true);
      expect(result.steps).toMatchObject([
        { id: "host-maintenance-contributions", target, outcome: "failed" },
      ]);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("skipped outcome on originally owned contribution blocks user-data-root deletion", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-skipped-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      writeFileSync(join(roots.userDataRoot, "evidence.txt"), "keep-me");
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files")]),
          execute: () => Effect.succeed({ outcome: "skipped", detail: "resource gone mid-run" }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [maintainer]),
      );
      expect(result.failed).toBe(true);
      expect(result.reportPath).toBeDefined();
      expect(result.steps.find((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toMatchObject(
        {
          outcome: "skipped",
        },
      );
      expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
        status: "owned",
        outcome: "failed",
      });
      expect(existsSync(join(roots.userDataRoot, "evidence.txt"))).toBe(true);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("install-record purge does not remove a blocked data root with a real install record", async () => {
    // Regression: binaryResolved + install-record purge previously called remove(userDataRoot)
    // even when blockUserDataRoot skipped the earlier user-data-root step, destroying evidence.
    const roots = makeUninstallRoots("lando-uninstall-contrib-record-block-");
    const binary = join(roots.root, "external", "lando");
    const record = join(roots.userDataRoot, "install", "record.json");
    const evidence = join(roots.userDataRoot, "evidence.txt");
    const removed: string[] = [];
    try {
      mkdirSync(join(roots.root, "external"), { recursive: true });
      mkdirSync(join(roots.userDataRoot, "install"), { recursive: true });
      writeFileSync(binary, "v4 executable", { mode: 0o755 });
      writeFileSync(evidence, "keep-me");
      const bytes = readFileSync(binary);
      writeFileSync(
        record,
        JSON.stringify({
          version: 1,
          data: {
            executable: {
              path: binary,
              builds: [
                {
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  size: bytes.length,
                  version: "4.2.0",
                },
              ],
            },
            shellProfiles: [],
          },
        }),
      );
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files")]),
          execute: () => Effect.succeed({ outcome: "manual", detail: "no longer owned" }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            remove: async (path) => {
              removed.push(path);
              // Still delete non-root targets so install-record/binary cleanup can proceed.
              if (path !== roots.userDataRoot) {
                rmSync(path, { recursive: true, force: true });
              }
            },
          }),
          [maintainer],
        ),
      );
      expect(result.failed).toBe(true);
      expect(result.reportPath).toBeDefined();
      expect(removed).not.toContain(roots.userDataRoot);
      expect(existsSync(evidence)).toBe(true);
      expect(existsSync(roots.userDataRoot)).toBe(true);
      expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
        status: "owned",
        outcome: "failed",
      });
      expect(result.steps.find((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toMatchObject(
        {
          outcome: "manual",
        },
      );
      expect(existsSync(record)).toBe(true);
      expect(readFileSync(binary, "utf8")).toBe("v4 executable");
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("owned contribution failure with a real install record still blocks install-record root purge", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-record-fail-");
    const binary = join(roots.root, "external", "lando");
    const record = join(roots.userDataRoot, "install", "record.json");
    const evidence = join(roots.userDataRoot, "evidence.txt");
    const removed: string[] = [];
    try {
      mkdirSync(join(roots.root, "external"), { recursive: true });
      mkdirSync(join(roots.userDataRoot, "install"), { recursive: true });
      writeFileSync(binary, "v4 executable", { mode: 0o755 });
      writeFileSync(evidence, "keep-me");
      const bytes = readFileSync(binary);
      writeFileSync(
        record,
        JSON.stringify({
          version: 1,
          data: {
            executable: {
              path: binary,
              builds: [
                {
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  size: bytes.length,
                  version: "4.2.0",
                },
              ],
            },
            shellProfiles: [],
          },
        }),
      );
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-files")]),
          execute: () => Effect.succeed({ outcome: "failed", error: "helper refused" }),
        },
      };
      const result = await Effect.runPromise(
        runUninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            remove: async (path) => {
              removed.push(path);
              if (path !== roots.userDataRoot) {
                rmSync(path, { recursive: true, force: true });
              }
            },
          }),
          [maintainer],
        ),
      );
      expect(result.failed).toBe(true);
      expect(result.reportPath).toBeDefined();
      expect(removed).not.toContain(roots.userDataRoot);
      expect(existsSync(evidence)).toBe(true);
      expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
        outcome: "failed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("blockUserDataRoot is monotonic across contribution catch paths", async () => {
    // Catch previously assigned blockUserDataRoot = (status === "owned"), which could
    // clear a prior true when a later step was not owned. Drive an owned failure then an
    // owned throw; root must stay blocked. Unit-level monotonic OR is also covered by
    // contributionBlocksUserDataRoot semantics under multi-step execution.
    const roots = makeUninstallRoots("lando-uninstall-contrib-monotonic-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      writeFileSync(join(roots.userDataRoot, "evidence.txt"), "keep-me");
      const first: HostMaintenanceContribution = {
        id: "first-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-a")]),
          execute: () => Effect.succeed({ outcome: "failed", error: "first failed" }),
        },
      };
      const second: HostMaintenanceContribution = {
        id: "second-helper",
        uninstall: {
          plan: () => Effect.succeed([ownedStep("unit-b")]),
          execute: () => {
            throw new Error("second blew up");
          },
        },
      };
      const result = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [first, second]),
      );
      expect(result.failed).toBe(true);
      expect(result.reportPath).toBeDefined();
      expect(existsSync(join(roots.userDataRoot, "evidence.txt"))).toBe(true);
      expect(result.steps.find((s) => s.id === "user-data-root")).toMatchObject({
        outcome: "failed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("dry-run and execution use the same registry contributions", async () => {
    const roots = makeUninstallRoots("lando-uninstall-contrib-same-reg-");
    const planCalls: string[] = [];
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      const maintainer: HostMaintenanceContribution = {
        id: "fake-helper",
        uninstall: {
          plan: ({ userDataRoot }) => {
            planCalls.push(userDataRoot);
            return Effect.succeed([ownedStep("unit-files")]);
          },
          execute: () => Effect.succeed({ outcome: "completed" }),
        },
      };
      const dry = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { dryRun: true, purge: true }), [maintainer]),
      );
      const live = await Effect.runPromise(
        runUninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }), [maintainer]),
      );
      expect(dry.steps.some((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toBe(true);
      expect(live.steps.some((s) => s.id === contributedStepId("fake-helper", "unit-files"))).toBe(true);
      expect(planCalls).toEqual([roots.userDataRoot, roots.userDataRoot]);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});
