import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepositoryError } from "@lando/git/repository-error";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import {
  HostApprovalRequiredError,
  LandofileValidationError,
  ProviderInternalError,
  ProviderUnavailableError,
  ServiceNotReadyError,
  WorkspaceNotStartedError,
  WorkspaceSourceError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { Effect, Exit, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";
import { fixture as targetFixture } from "./target-fixture.ts";

const gitFailure = (reason: GitRepositoryError["reason"]) =>
  new GitRepositoryError({
    reason,
    message: `The Git operation failed (${reason}).`,
    remediation: "Fix the Git repository, then retry.",
  });

const gitMap = [
  ["not-a-repository", "source", "not-a-repository"],
  ["git-redirected", "source", "git-redirected"],
  ["commit-missing", "source", "commit-missing"],
  ["base-missing", "source", "base-missing"],
  ["incomplete-history", "source", "incomplete-history"],
  ["too-large", "source", "too-large"],
  ["invalid-bundle", "source", "invalid-bundle"],
  ["unstable", "source", "unstable"],
  ["unsupported-layout", "source", "not-a-repository"],
  ["path-conflict", "request", "name-in-use"],
  ["ref-conflict", "request", "name-in-use"],
] as const satisfies readonly (readonly [GitRepositoryError["reason"], string, string])[];

const hostFaults = ["git-unavailable", "git-failed", "disk-unsupported", "unrepresentable"] as const;

test.each([...gitMap, ...hostFaults.map((fault) => [fault, undefined, undefined] as const)])(
  "records Git failure %s as its own verdict and never as provider-failed",
  (reason, tag, recordedReason) =>
    Effect.gen(function* () {
      const error = gitFailure(reason);
      const host = yield* targetFixture({
        probeSource: () => Effect.fail(error),
      });
      const intent = host.create("one");
      const result = yield* Effect.exit(host.run(intent));
      if (Exit.isSuccess(result)) throw new Error("Expected the Git probe to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toBe(error);
      expect(outcome.error).toMatchObject({ message: error.message, remediation: error.remediation });

      const raw = yield* Effect.promise(() =>
        readFile(join(host.root, "workspaces", "target.json"), "utf8").catch(() => ""),
      );
      expect(raw).not.toContain("GitRepositoryError");
      expect(raw).not.toContain("provider-failed");
      if (tag === undefined) {
        const status = yield* host.target.status({
          origin: host.origin,
          scope: host.scope,
          workspaceId: intent.workspaceId,
          requestId: intent.requestId,
          method: "create",
        });
        expect(status.pending).toMatchObject({ delivery: "unknown" });
        expect(status.pending).not.toHaveProperty("outcome");
        return;
      }
      const status = yield* host.target.status({
        origin: host.origin,
        scope: host.scope,
        workspaceId: intent.workspaceId,
        requestId: intent.requestId,
        method: "create",
      });
      expect(status.pending).toMatchObject({ delivery: "settled", outcome: recordedReason });
      const replay = yield* Effect.exit(host.run(intent));
      if (Exit.isSuccess(replay)) throw new Error("Expected the stored Git refusal to replay.");
      const replayError = failureOutcomeFromCause(replay.cause).error;
      expect(replayError).toMatchObject({
        _tag: tag === "source" ? "WorkspaceSourceError" : "WorkspaceRequestError",
        reason: recordedReason,
      });
      expect(replayError).not.toBeInstanceOf(GitRepositoryError);
    }).pipe(Effect.scoped, Effect.runPromise),
);

const startIntent = (
  f: LocalFixture,
  overrides: Partial<Extract<WorkspaceIntent, { method: "start" }>> = {},
) =>
  ({
    requestId: "start-one",
    workspaceId: f.workspaceId,
    name: f.workspaceName,
    method: "start" as const,
    generation: 1,
    scope: f.scope,
    machine: f.machine,
    ...overrides,
  }) satisfies Extract<WorkspaceIntent, { method: "start" }>;

const runningWorkspace = async (f: LocalFixture) => {
  const receipt = await Effect.runPromise(f.run(f.create()));
  expect(receipt.workspace?.state).toBe("running");
  return receipt;
};

test("authorizeStart refuses a replaced .git and records source/git-redirected", () =>
  withLocalFixture({}, async (fixture) => {
    await runningWorkspace(fixture);
    await rm(join(fixture.workspaceRoot, ".git"), { recursive: true, force: true });
    await mkdir(join(fixture.workspaceRoot, ".git"));
    const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
    expect(failure).toBeInstanceOf(GitRepositoryError);
    expect(failure).toMatchObject({ reason: "git-redirected" });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "start-one",
        method: "start",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "git-redirected" });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(/"tag":\s*"source",\s*"reason":\s*"git-redirected"/u);
    expect(raw).not.toContain("GitRepositoryError");
    expect(raw).not.toContain("provider-failed");
  }));

test("authorizeStart refuses a planted .lando/plugins and records source/app-plugins", () =>
  withLocalFixture({}, async (fixture) => {
    await runningWorkspace(fixture);
    await mkdir(join(fixture.workspaceRoot, ".lando", "plugins"), { recursive: true });
    const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({
      reason: "app-plugins",
      remediation: expect.stringContaining("Remove .lando/plugins"),
    });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "start-one",
        method: "start",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "app-plugins" });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(/"tag":\s*"source",\s*"reason":\s*"app-plugins"/u);
    expect(raw).not.toContain("provider-failed");
  }));

test("a refused start retains a previous reason, but an admitted unfinished start clears it", () =>
  withLocalFixture({}, async (fixture) => {
    const plugins = join(fixture.workspaceRoot, ".lando", "plugins");
    fixture.setAfterCheckout(() => mkdir(plugins, { recursive: true }).then(() => {}));
    const created = await Effect.runPromise(Effect.flip(fixture.run(fixture.create())));
    expect(created).toMatchObject({ reason: "app-plugins" });
    const start = startIntent(fixture);
    const refused = await Effect.runPromise(Effect.flip(fixture.run({ ...start, generation: 0 })));
    expect(refused).toMatchObject({ reason: "stale" });
    const stillRefused = await Effect.runPromise(
      fixture.target.status({ workspaceId: start.workspaceId, scope: start.scope, origin: fixture.origin }),
    );
    expect(stillRefused.workspace?.reason).toBe("app-plugins");
    await rm(plugins, { recursive: true });
    fixture.setStartHandler(() =>
      Effect.fail(
        new WorkspaceUncertainError({
          reason: "outcome-unknown",
          message: "The start outcome is unknown.",
          remediation: "Inspect the workspace before retrying.",
        }),
      ),
    );
    fixture.setObserve(() => ({ runtime: "unknown" }));
    const admitted = await Effect.runPromiseExit(fixture.run({ ...start, requestId: "start-two" }));
    if (Exit.isSuccess(admitted)) throw new Error("Expected an unfinished activation.");
    const status = await Effect.runPromise(
      fixture.target.status({ ...start, requestId: "start-two", origin: fixture.origin }),
    );
    expect(status.workspace?.generation).toBe(2);
    expect(status.pending?.delivery).toBe("unfinished");
    expect(status.workspace?.reason).toBeUndefined();
  }));

test.each([
  [
    "an overridden name",
    (f: LocalFixture) => f.setWorkspacePlan({ name: "wrong-name" }),
    "gives the app another name",
    ".lando.user.yml",
  ],
  [
    "planned host-proxy",
    (f: LocalFixture) => {
      const service = f.hostProxyService();
      f.setWorkspacePlan({ services: { [service.name]: service } });
    },
    "would get access to lando on the host",
    "Undo the change to .lando.local.yml",
  ],
  [
    "applied host-proxy",
    (f: LocalFixture) => {
      const service = f.hostProxyService();
      f.setAppliedPlan({ services: { [service.name]: service } });
    },
    "have access to lando on the host",
    "lando workspace:stop",
  ],
  [
    "host-proxy both applied and planned by an edited override",
    (f: LocalFixture) => {
      const service = f.hostProxyService();
      f.setAppliedPlan({ services: { [service.name]: service } });
      f.setWorkspacePlan({ services: { [service.name]: service }, extensions: {} });
    },
    "have access to lando on the host",
    "lando workspace:stop",
  ],
  [
    "a broken Landofile",
    (f: LocalFixture) =>
      f.setWorkspacePlanError(
        new LandofileValidationError({
          message: "The workspace Landofile is broken.",
          file: join(f.workspaceRoot, ".lando.yml"),
          issues: [],
          remediation: "Fix the Landofile.",
        }),
      ),
    "The workspace Landofile is broken.",
    "Fix the Landofile.",
  ],
] as const)(
  "a start of a running workspace with %s says why and records start/start-failed",
  (_label, configure, message, remediation) =>
    withLocalFixture({}, async (fixture) => {
      await runningWorkspace(fixture);
      configure(fixture);
      const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
      expect(failure).toBeInstanceOf(WorkspaceNotStartedError);
      expect(failure).toMatchObject({
        reason: "start-failed",
        message: expect.stringContaining(message),
        remediation: expect.stringContaining(remediation),
      });
      const status = await Effect.runPromise(
        fixture.target.status({
          origin: fixture.origin,
          scope: fixture.scope,
          workspaceId: fixture.workspaceId,
          requestId: "start-one",
          method: "start",
        }),
      );
      expect(status.pending).toMatchObject({ delivery: "settled", outcome: "start-failed" });
      const raw = await readFile(fixture.targetPath, "utf8");
      expect(raw).toMatch(/"tag":\s*"start",\s*"reason":\s*"start-failed"/u);
      expect(raw).not.toContain(message);
    }),
);

test("an app with service profiles starts, and starts again while it runs", () =>
  withLocalFixture(
    {
      services:
        "  web:\n    type: lando\n    image: alpine:3\n    home: false\n" +
        "  debugger:\n    type: lando\n    image: alpine:3\n    home: false\n    profiles: [debug]\n",
    },
    async (fixture) => {
      await runningWorkspace(fixture);
      expect(fixture.startCalls.map(({ services }) => services?.map(String))).toEqual([["web"]]);
      const again = await Effect.runPromise(fixture.run(startIntent(fixture)));
      expect(again).toMatchObject({ delivery: "settled", workspace: { state: "running" } });
      expect(fixture.startCalls).toHaveLength(1);
    },
  ));

test.each([
  [
    "a default service that needs a profiled one",
    "  web:\n    type: lando\n    image: alpine:3\n    depends_on: [db]\n" +
      "  db:\n    type: lando\n    image: alpine:3\n    profiles: [data]\n",
    "web depends on db",
    "remove `profiles` from the service it depends on",
  ],
  [
    "an invalid profile name",
    "  web:\n    type: lando\n    image: alpine:3\n    profiles: [Not Valid]\n",
    "Service web uses invalid profile",
    "Fix the reported problem in the workspace folder",
  ],
] as const)("a create with %s gives workspace advice", (_label, services, message, advice) =>
  withLocalFixture({ services }, async (fixture) => {
    const failure = await Effect.runPromise(Effect.flip(fixture.run(fixture.create())));
    expect(failure).toMatchObject({
      message: expect.stringContaining(message),
      remediation: expect.stringContaining(advice),
    });
    expect(failure).toMatchObject({
      remediation: expect.stringContaining(`lando workspace:start ${fixture.workspaceName}`),
    });
    expect(fixture.startCalls).toEqual([]);
  }),
);

test("a start of a running workspace keeps a provider error as itself", () =>
  withLocalFixture({}, async (fixture) => {
    await runningWorkspace(fixture);
    const unavailable = new ProviderUnavailableError({
      providerId: "test",
      operation: "plan",
      message: "The provider is unavailable.",
      remediation: "Restore the runtime provider.",
    });
    fixture.setWorkspacePlanError(unavailable);
    const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
    expect(failure).toBe(unavailable);
  }));

test("authorizeStart records a missing approval as owner approval-required with workspace:start", () =>
  withLocalFixture({}, async (fixture) => {
    await runningWorkspace(fixture);
    fixture.setWorkspacePlanError(
      new HostApprovalRequiredError({
        appRoot: fixture.workspaceRoot,
        items: [{ kind: "plan-exposure", file: join(fixture.workspaceRoot, ".lando.ts"), path: [] }],
        message: "This project needs your approval to use your computer.",
        remediation: "Review the listed items, then run `lando app:trust`.",
      }),
    );
    const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
    expect(failure).toBeInstanceOf(HostApprovalRequiredError);
    expect(failure.remediation).toBe(`Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`);
    expect(failure.remediation).not.toContain("app:trust");
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "start-one",
        method: "start",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "approval-required" });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(
      /"tag":\s*"owner",\s*"owner":\s*"HostApprovalRequiredError",\s*"reason":\s*"approval-required"/u,
    );
  }));

test("activate approval missing settles stopped approval-required and replays workspace:start", () =>
  withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
    fixture.interaction.answer = false;
    const intent = fixture.create();
    const result = await Effect.runPromise(Effect.exit(fixture.run(intent)));
    if (Exit.isSuccess(result)) throw new Error("Expected activation to fail approval.");
    const outcome = failureOutcomeFromCause(result.cause);
    if (!(outcome.error instanceof HostApprovalRequiredError))
      throw new Error("Expected activation approval failure.");
    expect(outcome.error.remediation).toBe(
      `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
    );
    expect(outcome.error.remediation).not.toContain("app:trust");
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "settled",
      completed: ["checkout"],
      workspace: { state: "stopped", reason: "approval-required" },
      next: [],
    });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: intent.requestId,
        method: "create",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "approval-required" });
    const replay = await Effect.runPromise(Effect.flip(fixture.run(intent)));
    expect(replay).toMatchObject({
      _tag: "HostApprovalRequiredError",
      reason: "approval-required",
      remediation: `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
    });
    expect(replay.remediation).not.toContain("app:trust");
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).not.toContain("app:trust");
  }));

test("a checkout Git failure shows the Git error and stores no verdict", () =>
  Effect.gen(function* () {
    const error = gitFailure("git-redirected");
    const host = yield* targetFixture({
      before: ({ entry }) => (entry.step === "checkout" ? Effect.fail(error) : Effect.void),
    });
    const intent = host.create("one");
    const result = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(result)) throw new Error("Expected checkout to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBe(error);
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "unfinished",
      completed: [],
      workspace: { state: "partial" },
    });
    const status = yield* host.target.status({
      origin: host.origin,
      scope: host.scope,
      workspaceId: intent.workspaceId,
      requestId: intent.requestId,
      method: "create",
    });
    expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
    expect(status.pending).not.toHaveProperty("outcome");
    const raw = yield* Effect.promise(() => readFile(join(host.root, "workspaces", "target.json"), "utf8"));
    expect(raw).not.toContain("GitRepositoryError");
    expect(raw).not.toContain("provider-failed");
    expect(raw).not.toContain('"failure"');
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["broken Landofile", "unavailable provider"] as const)(
  "checkout %s stays live and leaves a partial workspace with no verdict",
  (kind) =>
    withLocalFixture({}, async (fixture) => {
      const error =
        kind === "broken Landofile"
          ? new LandofileValidationError({
              message: "The project Landofile is broken.",
              file: join(fixture.projectRoot, ".lando.yml"),
              issues: [],
              remediation: "Fix the Landofile.",
            })
          : new ProviderUnavailableError({
              providerId: "test",
              operation: "plan",
              message: "The provider is unavailable.",
              remediation: "Restore the runtime provider.",
            });
      fixture.setProjectPlanError(error);
      const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
      if (Exit.isSuccess(result)) throw new Error("Expected checkout to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      if (kind === "broken Landofile") {
        expect(outcome.error).toBeInstanceOf(WorkspaceSourceError);
        expect(outcome.error).toMatchObject({
          reason: "not-an-app",
          message: "The project Landofile is broken.",
          remediation: "Fix the reported problem, then run `lando workspace:create --request create-one`.",
        });
      } else {
        expect(outcome.error).toBe(error);
      }
      expect(outcome.workspaceReceipt).toMatchObject({
        delivery: "unfinished",
        completed: [],
        workspace: { state: "partial" },
      });
      const status = await Effect.runPromise(
        fixture.target.status({
          origin: fixture.origin,
          scope: fixture.scope,
          workspaceId: fixture.workspaceId,
          requestId: "create-one",
          method: "create",
        }),
      );
      expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
      expect(status.pending).not.toHaveProperty("outcome");
      const raw = await readFile(fixture.targetPath, "utf8");
      expect(raw).not.toContain('"failure"');
      expect(raw).not.toContain("provider-failed");
    }),
);

test("checkout passes a missing project approval as HostApprovalRequiredError and keeps partial", () =>
  withLocalFixture({}, async (fixture) => {
    const approval = new HostApprovalRequiredError({
      appRoot: fixture.projectRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.projectRoot, ".lando.ts"), path: [] }],
      message: "This project needs your approval to use your computer.",
      remediation: "Review the listed items, then run `lando app:trust`.",
    });
    fixture.setProjectPlanError(approval);
    const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
    if (Exit.isSuccess(result)) throw new Error("Expected checkout to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBe(approval);
    expect(approval.remediation).toContain("lando app:trust");
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "unfinished",
      completed: [],
      workspace: { state: "partial" },
    });
  }));

test("an activate folder Git failure shows the Git error and records start/start-failed", () =>
  withLocalFixture({}, async (fixture) => {
    fixture.setAfterCheckout(async () => {
      await rm(join(fixture.workspaceRoot, ".git"), { recursive: true, force: true });
      await mkdir(join(fixture.workspaceRoot, ".git"));
    });
    const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
    if (Exit.isSuccess(result)) throw new Error("Expected activation to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBeInstanceOf(GitRepositoryError);
    expect(outcome.error).toMatchObject({ reason: "git-redirected" });
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "settled",
      completed: ["checkout"],
      workspace: { state: "stopped", reason: "start-failed" },
    });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "create-one",
        method: "create",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "start-failed" });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(/"tag":\s*"start",\s*"reason":\s*"start-failed"/u);
    expect(raw).not.toContain("GitRepositoryError");
    expect(raw).not.toContain("provider-failed");
  }));

test("a planted .lando/plugins during activation records source/app-plugins", () =>
  withLocalFixture({}, async (fixture) => {
    fixture.setAfterCheckout(async () => {
      await mkdir(join(fixture.workspaceRoot, ".lando", "plugins"), { recursive: true });
    });
    const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
    if (Exit.isSuccess(result)) throw new Error("Expected activation to fail app plugins.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBeInstanceOf(WorkspaceSourceError);
    expect(outcome.error).toMatchObject({
      reason: "app-plugins",
      remediation: expect.stringContaining("Remove .lando/plugins"),
    });
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "settled",
      completed: ["checkout"],
      workspace: { state: "stopped", reason: "app-plugins" },
    });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "create-one",
        method: "create",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "app-plugins" });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(/"tag":\s*"source",\s*"reason":\s*"app-plugins"/u);
    expect(raw).not.toContain("provider-failed");
  }));

test("a host-proxy refusal in activate shows LandoCommandError and records start/start-failed", () =>
  withLocalFixture({}, async (fixture) => {
    const service = fixture.hostProxyService();
    fixture.setWorkspacePlan({ services: { [service.name]: service } });
    const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
    if (Exit.isSuccess(result)) throw new Error("Expected activation to fail host-proxy.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toMatchObject({
      _tag: "LandoCommandError",
      message:
        "The workspace's containers would get access to lando on the host, which a workspace does not allow.",
    });
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "settled",
      completed: ["checkout"],
      workspace: { state: "stopped", reason: "start-failed" },
    });
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).toMatch(/"tag":\s*"start",\s*"reason":\s*"start-failed"/u);
  }));

test.each(["provider", "not-ready", "start-error"] as const)(
  "an activate %s failure keeps its live error and records its owner verdict",
  (kind) =>
    withLocalFixture({}, async (fixture) => {
      const failure =
        kind === "provider"
          ? new ProviderInternalError({
              providerId: "test",
              operation: "start",
              message: "The provider failed.",
              remediation: "Inspect the provider.",
            })
          : kind === "not-ready"
            ? new ServiceNotReadyError({
                app: fixture.expectedWorkspaceName,
                service: "web",
                providerId: "test",
                reason: "healthcheck-failed",
                message: "The service did not become ready.",
                remediation: "Inspect the logs.",
              })
            : new LandofileValidationError({
                message: "The workspace plan failed to start.",
                file: join(fixture.workspaceRoot, ".lando.yml"),
                issues: [],
                remediation: "Fix the Landofile.",
              });
      fixture.setStartHandler(() => Effect.fail(failure));
      const result = await Effect.runPromise(Effect.exit(fixture.run(fixture.create())));
      if (Exit.isSuccess(result)) throw new Error("Expected activation to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toBe(failure);
      const status = await Effect.runPromise(
        fixture.target.status({
          origin: fixture.origin,
          scope: fixture.scope,
          workspaceId: fixture.workspaceId,
          requestId: "create-one",
          method: "create",
        }),
      );
      expect(status.pending).toMatchObject({
        delivery: "settled",
        outcome:
          kind === "provider"
            ? "provider-failed"
            : kind === "not-ready"
              ? "healthcheck-failed"
              : "start-failed",
      });
      const raw = await readFile(fixture.targetPath, "utf8");
      expect(raw).not.toContain(failure.message);
    }),
);

const unreadable = test.skipIf(process.platform === "win32" || process.getuid?.() === 0);

unreadable.each(["activate", "authorizeStart"] as const)(
  "an unreadable .lando is a live Git host fault for %s",
  (action) =>
    withLocalFixture({}, async (fixture) => {
      let lando: string | undefined;
      const lockLando = async (root: string) => {
        lando = join(root, ".lando");
        await mkdir(lando, { recursive: true });
        await chmod(lando, 0o000);
      };
      if (action === "activate") fixture.setAfterCheckout(lockLando);
      else await runningWorkspace(fixture);
      if (action === "authorizeStart") await lockLando(fixture.workspaceRoot);
      try {
        const result = await Effect.runPromise(
          Effect.exit(fixture.run(action === "activate" ? fixture.create() : startIntent(fixture))),
        );
        if (Exit.isSuccess(result)) throw new Error("Expected the unreadable folder to fail.");
        const outcome = failureOutcomeFromCause(result.cause);
        expect(outcome.error).toBeInstanceOf(GitRepositoryError);
        expect(outcome.error).toMatchObject({
          reason: "git-failed",
          message: expect.stringContaining("Lando could not check .lando in the workspace folder:"),
          remediation: `Fix the reported problem with .lando in the workspace folder, then run \`lando workspace:start ${fixture.workspaceName}\` again.`,
        });
        const raw = await readFile(fixture.targetPath, "utf8");
        expect(raw).not.toContain("app-plugins");
        if (action === "authorizeStart") expect(raw).not.toContain("start-one");
      } finally {
        if (lando !== undefined) await chmod(lando, 0o755);
      }
    }),
);

test.each(["yes", "no", "no terminal"] as const)(
  "a second start on a running workspace with changed .lando.ts: %s",
  (mode) =>
    withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
      fixture.interaction.answer = true;
      await runningWorkspace(fixture);
      const confirms = fixture.interaction.confirmCalls.length;
      const starts = fixture.startCalls.length;
      expect(confirms).toBe(1);
      await writeFile(
        join(fixture.workspaceRoot, ".lando.ts"),
        `export default { name: ${JSON.stringify(fixture.projectName)} };\n// changed\n`,
      );
      if (mode === "yes") {
        const receipt = await Effect.runPromise(fixture.run(startIntent(fixture)));
        expect(receipt).toMatchObject({
          delivery: "settled",
          workspace: { state: "running", generation: 2 },
        });
        expect(fixture.interaction.confirmCalls).toHaveLength(confirms + 1);
        expect(fixture.startCalls).toHaveLength(starts);
        return;
      }
      if (mode === "no") fixture.interaction.answer = false;
      else fixture.interaction.interactive = false;
      const failure = await Effect.runPromise(Effect.flip(fixture.run(startIntent(fixture))));
      expect(failure).toBeInstanceOf(HostApprovalRequiredError);
      expect(failure).toMatchObject({
        remediation: `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
      });
      expect(failure.remediation).not.toContain("app:trust");
      expect(fixture.interaction.confirmCalls).toHaveLength(mode === "no" ? confirms + 1 : confirms);
    }),
);

test("a resumed workspace activation never asks for TypeScript approval", () =>
  withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
    fixture.interaction.answer = true;
    fixture.setStartHandler(() =>
      Effect.fail(
        new WorkspaceUncertainError({
          reason: "outcome-unknown",
          message: "The start outcome is unknown.",
          remediation: "Inspect the workspace before retrying.",
        }),
      ),
    );
    const intent = fixture.create();
    const first = await Effect.runPromise(Effect.exit(fixture.run(intent)));
    expect(Exit.isFailure(first)).toBe(true);
    const confirms = fixture.interaction.confirmCalls.length;
    expect(confirms).toBe(1);
    await writeFile(
      join(fixture.workspaceRoot, ".lando.ts"),
      `export default { name: ${JSON.stringify(fixture.projectName)} };\n// changed\n`,
    );
    const resumed = await Effect.runPromise(Effect.exit(fixture.run(intent)));
    expect(Exit.isFailure(resumed)).toBe(true);
    expect(fixture.interaction.confirmCalls).toHaveLength(confirms);
    expect(fixture.planCalls.at(-1)).toMatchObject({
      root: fixture.workspaceRoot,
      promptAllowed: false,
    });
  }));

test("a resume whose checkout lost .git/HEAD shows the Git error and stays unfinished", () =>
  withLocalFixture({}, async (fixture) => {
    let appeared!: () => void;
    const ready = new Promise<void>((resolve) => {
      appeared = resolve;
    });
    fixture.setAfterCheckout(async () => {
      appeared();
      await new Promise<void>(() => {});
    });
    const intent = fixture.create();
    const fiber = Effect.runFork(fixture.run(intent));
    await ready;
    await Effect.runPromise(Fiber.interrupt(fiber));
    await rm(join(fixture.workspaceRoot, ".git", "HEAD"));
    const result = await Effect.runPromise(Effect.exit(fixture.run(intent)));
    if (Exit.isSuccess(result)) throw new Error("Expected the resume to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBeInstanceOf(GitRepositoryError);
    expect(outcome.error).toMatchObject({ reason: "git-redirected" });
    expect(outcome.workspaceReceipt).toMatchObject({
      delivery: "unfinished",
      completed: [],
      workspace: { state: "partial" },
    });
    const status = await Effect.runPromise(
      fixture.target.status({
        origin: fixture.origin,
        scope: fixture.scope,
        workspaceId: fixture.workspaceId,
        requestId: "create-one",
        method: "create",
      }),
    );
    expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
    expect(status.pending).not.toHaveProperty("outcome");
    const raw = await readFile(fixture.targetPath, "utf8");
    expect(raw).not.toContain('"failure"');
  }));
