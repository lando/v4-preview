import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepositoryError } from "@lando/git/repository-error";
import { prepareLandofileSource } from "@lando/landofile/source";
import {
  HostApprovalRequiredError,
  LandoCommandError,
  LandofileValidationError,
  WorkspaceNotStartedError,
  WorkspaceSourceError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { WORKTREE_ISOLATION_PLAN_KEY } from "../../src/planner/worktree-isolation.ts";
import {
  ProjectApprovalRootPin,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
} from "../../src/project-approval/authorize.ts";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import { type WorktreeStart, authorizeStart, performActivate } from "../../src/workspaces/local/activate.ts";
import { performCheckout } from "../../src/workspaces/local/checkout.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

const checkedOut = async (fixture: LocalFixture) => {
  const completed = await Effect.runPromise(
    fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand())),
  );
  if (completed.step !== "checkout") throw new Error("Expected checkout.");
  const workspace = fixture.workspaceState({ checkout: completed.checkout });
  return {
    checkout: completed.checkout,
    workspace,
    activateCommand: fixture.activateCommand(workspace),
    planCallCount: fixture.planCalls.length,
  };
};

const activating = (
  fixture: LocalFixture,
  command: ReturnType<LocalFixture["activateCommand"]>,
  calls: WorktreeStart[] = [],
) =>
  performActivate(command, (launch) =>
    Effect.sync(() => {
      calls.push(launch);
    }),
  ).pipe((effect) => fixture.provide(effect));

const marker = (workspaceId: string, slug: string) => ({
  [WORKTREE_ISOLATION_PLAN_KEY]: { slug, hostnames: [], ports: [], workspace: workspaceId },
});

const refusalTexts = {
  marker: (f: LocalFixture) => ({
    message: "The workspace's .lando.local.yml no longer belongs to this workspace.",
    remediation: `Undo the change to .lando.local.yml in the workspace folder, then run \`lando workspace:start ${f.workspaceName}\` again.`,
  }),
  name: (f: LocalFixture) => ({
    message: "The workspace's Landofile gives the app another name.",
    remediation: `In the workspace folder, undo any change to \`name\` in .lando.local.yml and remove \`name\` from .lando.user.yml or .lando.user.ts, then run \`lando workspace:start ${f.workspaceName}\` again.`,
  }),
  hostProxy: (f: LocalFixture) => ({
    message:
      "The workspace's containers would get access to lando on the host, which a workspace does not allow.",
    remediation: `Undo the change to .lando.local.yml in the workspace folder, then run \`lando workspace:start ${f.workspaceName}\` again.`,
  }),
};

const planRefusals = [
  [
    "wrong marker workspace",
    (f: LocalFixture) => f.setWorkspacePlan({ extensions: marker("ws_other", f.isolationSlug) }),
    refusalTexts.marker,
  ],
  [
    "wrong marker slug",
    (f: LocalFixture) => f.setWorkspacePlan({ extensions: marker(f.workspaceId, "other-slug") }),
    refusalTexts.marker,
  ],
  ["another app name", (f: LocalFixture) => f.setWorkspacePlan({ name: "wrong-name" }), refusalTexts.name],
  [
    "host-proxy services",
    (f: LocalFixture) => {
      const service = f.hostProxyService();
      f.setWorkspacePlan({ services: { [service.name]: service } });
    },
    refusalTexts.hostProxy,
  ],
  [
    "a wrong marker and another name",
    (f: LocalFixture) => {
      f.setWorkspacePlan({
        name: "wrong-name",
        extensions: marker("ws_other", f.isolationSlug),
      });
    },
    refusalTexts.marker,
  ],
  [
    "another name and host-proxy services",
    (f: LocalFixture) => {
      const service = f.hostProxyService();
      f.setWorkspacePlan({
        name: "wrong-name",
        services: { [service.name]: service },
      });
    },
    refusalTexts.name,
  ],
] as const;

test("activates the checked-out workspace through the reused worktree start", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const calls: WorktreeStart[] = [];
    const completed = await Effect.runPromise(activating(fixture, started.activateCommand, calls));
    if (completed.step !== "activate") throw new Error("Expected activation.");
    expect(completed.activation).toEqual({
      enforcement: "advisory",
      enforcementReason: "provider-unsupported",
      trust: "none-required",
      services: ["web"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.target.plan.name).toBe(fixture.expectedWorkspaceName);
    const callsAfterCheckout = fixture.planCalls.slice(started.planCallCount);
    expect(callsAfterCheckout.every((call) => call.root === fixture.workspaceRoot)).toBe(true);
    expect(callsAfterCheckout.find((call) => call.options.capabilities === "available")).toMatchObject({
      root: fixture.workspaceRoot,
      options: { purpose: "existing" },
    });
    expect(callsAfterCheckout.find((call) => call.options.capabilities === "live")).toMatchObject({
      root: fixture.workspaceRoot,
      options: { purpose: "create" },
      promptAllowed: true,
    });
  }));

test.each(planRefusals)(
  "refuses a workspace plan with %s for activate and authorizeStart",
  (_label, configure, texts) =>
    withLocalFixture({ interactive: true }, async (fixture) => {
      fixture.interaction.answer = true;
      const started = await checkedOut(fixture);
      configure(fixture);
      const expected = texts(fixture);
      const calls: WorktreeStart[] = [];
      const activation = await Effect.runPromise(
        Effect.flip(activating(fixture, fixture.activateCommand(started.workspace), calls)),
      );
      expect(activation).toBeInstanceOf(LandoCommandError);
      expect(activation).toMatchObject(expected);
      expect(calls).toEqual([]);
      const authorization = await Effect.runPromise(
        Effect.flip(fixture.provide(authorizeStart(started.workspace))),
      );
      expect(authorization).toBeInstanceOf(WorkspaceNotStartedError);
      expect(authorization).toMatchObject({ reason: "start-failed", ...expected });
      expect(fixture.interaction.confirmCalls).toEqual([]);
    }),
);

test.each([
  ["activate", "replaced .git"],
  ["activate", "planted .lando/plugins"],
  ["authorizeStart", "replaced .git"],
  ["authorizeStart", "planted .lando/plugins"],
] as const)("%s refuses a %s before planning or asking", (action, failureKind) =>
  withLocalFixture({ interactive: true }, async (fixture) => {
    fixture.interaction.answer = true;
    const started = await checkedOut(fixture);
    const before = fixture.planCalls.length;
    if (failureKind === "replaced .git") {
      await rm(join(fixture.workspaceRoot, ".git"), { recursive: true, force: true });
      await mkdir(join(fixture.workspaceRoot, ".git"));
    } else {
      await mkdir(join(fixture.workspaceRoot, ".lando", "plugins"), { recursive: true });
      await writeFile(join(fixture.workspaceRoot, ".lando", "plugins", "host.ts"), "export default {};\n");
    }
    const calls: WorktreeStart[] = [];
    const failure = await Effect.runPromise(
      Effect.flip(
        action === "activate"
          ? activating(fixture, fixture.activateCommand(started.workspace), calls)
          : fixture.provide(authorizeStart(started.workspace)),
      ),
    );
    if (failureKind === "replaced .git") {
      expect(failure).toBeInstanceOf(GitRepositoryError);
      expect(failure).toMatchObject({ reason: "git-redirected" });
    } else {
      expect(failure).toBeInstanceOf(WorkspaceSourceError);
      expect(failure).toMatchObject({ reason: "app-plugins" });
    }
    expect(fixture.planCalls).toHaveLength(before);
    expect(fixture.interaction.confirmCalls).toEqual([]);
    expect(calls).toEqual([]);
  }),
);

test.each([
  ["activate", ".git/commondir", "git-redirected"],
  ["activate", ".lando/plugins", "app-plugins"],
  ["authorizeStart", ".git/commondir", "git-redirected"],
  ["authorizeStart", ".lando/plugins", "app-plugins"],
] as const)("%s refuses a %s that appeared while its question was open", (action, path, reason) =>
  withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
    const { checkout } = await checkedOut(fixture);
    await mkdir(join(fixture.workspaceRoot, ".lando"), { recursive: true });
    fixture.interaction.answer = () => {
      writeFileSync(join(fixture.workspaceRoot, path), "../elsewhere\n");
      return true;
    };
    const before = fixture.planCalls.length;
    const calls: WorktreeStart[] = [];
    const failure = await Effect.runPromise(
      Effect.flip(
        action === "activate"
          ? activating(fixture, fixture.activateCommand(fixture.workspaceState({ checkout })), calls)
          : fixture.provide(authorizeStart(fixture.workspaceState({ checkout, state: "running" }))),
      ),
    );
    expect(failure).toMatchObject({ reason });
    expect(fixture.interaction.confirmCalls).toHaveLength(1);
    expect(fixture.planCalls).toHaveLength(before);
    expect(calls).toEqual([]);
  }),
);

test.each([
  [".git/commondir", "git-redirected"],
  [".lando/plugins", "app-plugins"],
] as const)("a %s that appeared while the plan asked for approval starts nothing", (path, reason) =>
  withLocalFixture({}, async (fixture) => {
    const { checkout } = await checkedOut(fixture);
    await mkdir(join(fixture.workspaceRoot, ".lando"), { recursive: true });
    fixture.setWhilePlanningWorkspace(() =>
      writeFileSync(join(fixture.workspaceRoot, path), "../elsewhere\n"),
    );
    const calls: WorktreeStart[] = [];
    const failure = await Effect.runPromise(
      Effect.flip(activating(fixture, fixture.activateCommand(fixture.workspaceState({ checkout })), calls)),
    );
    expect(failure).toMatchObject({ reason });
    expect(calls).toEqual([]);
  }),
);

test("turn a plan with no profile-free services into a workspace-worded refusal", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    fixture.setWorkspacePlan({ services: {} });
    const failure = await Effect.runPromise(Effect.flip(activating(fixture, started.activateCommand)));
    expect(failure).toBeInstanceOf(LandoCommandError);
    expect(failure).toMatchObject({
      message: "This app has no services that start without a profile.",
      remediation: `Add a service without \`profiles\` to the workspace's Landofile, then run \`lando workspace:start ${fixture.workspaceName}\` again.`,
    });
  }));

test("keeps a planning StartAppError as itself", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const broken = new LandofileValidationError({
      message: "The workspace Landofile is broken.",
      file: join(fixture.workspaceRoot, ".lando.yml"),
      issues: [],
      remediation: "Fix the Landofile.",
    });
    fixture.setWorkspacePlanError(broken);
    const failure = await Effect.runPromise(
      Effect.flip(activating(fixture, fixture.activateCommand(started.workspace))),
    );
    expect(failure).toBe(broken);
  }));

test("rewrites a start handler's workspace approval failure to workspace:start", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const approval = new HostApprovalRequiredError({
      appRoot: fixture.workspaceRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.workspaceRoot, ".lando.ts"), path: [] }],
      message: "This project needs your approval to use your computer.",
      remediation: "Review the listed items, then run `lando app:trust`.",
    });
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performActivate(started.activateCommand, () => Effect.fail(approval)))),
    );
    expect(failure).toBeInstanceOf(HostApprovalRequiredError);
    expect(failure).toMatchObject({
      appRoot: fixture.workspaceRoot,
      message: "The workspace needs your approval before it can start.",
      remediation: `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
    });
    expect(failure.remediation).not.toContain("app:trust");
  }));

test("keeps the explanation and fix for unresolved workspace exposure", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const message = "Lando can't tell what the listed settings allow, so nobody can approve them.";
    const approval = new HostApprovalRequiredError({
      appRoot: fixture.workspaceRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.workspaceRoot, ".lando.yml"), path: [] }],
      message,
      remediation:
        "Give each listed setting a plain value that Lando supports, in the service that uses it, then run the command again.",
    });
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performActivate(started.activateCommand, () => Effect.fail(approval)))),
    );
    expect(failure).toMatchObject({
      message,
      remediation: `Give each listed setting a plain value that Lando supports, in the service that uses it. Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
    });
  }));

test("asks once for a workspace TypeScript layer on yes, stores the approval, and starts", () =>
  withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
    fixture.interaction.answer = true;
    const started = await checkedOut(fixture);
    const calls: WorktreeStart[] = [];
    const completed = await Effect.runPromise(activating(fixture, started.activateCommand, calls));
    if (completed.step !== "activate") throw new Error("Expected activation.");
    expect(completed.activation.trust).toBe("workspace-approved");
    expect(fixture.interaction.confirmCalls).toHaveLength(1);
    expect(calls).toHaveLength(1);

    const loaded = await Effect.runPromise(
      fixture.provide(
        prepareLandofileSource(join(fixture.workspaceRoot, ".lando.ts")).pipe(
          Effect.provide(projectTypeScriptApprovalLayer()),
        ),
      ),
    );
    expect(loaded.value).toEqual({ name: fixture.projectName });
  }));

test.each(["declined", "no terminal"] as const)(
  "fails closed with workspace:start when the workspace TypeScript layer is %s",
  (mode) =>
    withLocalFixture({ landofile: "ts", interactive: true }, async (fixture) => {
      if (mode === "declined") fixture.interaction.answer = false;
      else fixture.interaction.interactive = false;
      const started = await checkedOut(fixture);
      const calls: WorktreeStart[] = [];
      const failure = await Effect.runPromise(
        Effect.flip(activating(fixture, started.activateCommand, calls)),
      );
      expect(failure).toBeInstanceOf(HostApprovalRequiredError);
      expect(failure).toMatchObject({
        message: "The workspace needs your approval before it can start.",
        remediation: `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
      });
      expect(failure.remediation).not.toContain("app:trust");
      expect(fixture.interaction.confirmCalls).toHaveLength(mode === "declined" ? 1 : 0);
      expect(calls).toEqual([]);
      const denied = await Effect.runPromise(
        Effect.flip(
          fixture.provide(
            prepareLandofileSource(join(fixture.workspaceRoot, ".lando.ts")).pipe(
              Effect.provide(projectTypeScriptApprovalLayer()),
            ),
          ),
        ),
      );
      expect(denied).toBeInstanceOf(HostApprovalRequiredError);
    }),
);

test.each([
  ["activate", "broken"],
  ["activate", "renamed"],
  ["authorizeStart", "broken"],
  ["authorizeStart", "renamed"],
] as const)("%s succeeds while the project's plan is %s and never plans the project root", (action, state) =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    if (state === "broken")
      fixture.setProjectPlanError(
        new LandofileValidationError({
          message: "The project Landofile is broken.",
          file: join(fixture.projectRoot, ".lando.yml"),
          issues: [],
          remediation: "Fix the project Landofile.",
        }),
      );
    else {
      fixture.setProjectPlan({ name: "renamed", slug: "renamed" });
      await fixture.projectFile(".lando.yml", "name: renamed\n");
    }
    const calls: WorktreeStart[] = [];
    if (action === "activate") {
      const completed = await Effect.runPromise(activating(fixture, started.activateCommand, calls));
      if (completed.step !== "activate") throw new Error("Expected activation.");
      expect(calls).toHaveLength(1);
    } else {
      expect(await Effect.runPromise(fixture.provide(authorizeStart(started.workspace)))).toBeUndefined();
    }
    const later = fixture.planCalls.slice(started.planCallCount);
    expect(later.some((call) => call.root === fixture.projectRoot)).toBe(false);
  }),
);

test("authorizeStart plans read-only with a disallowed prompt and never asks", () =>
  withLocalFixture({ interactive: true, promptAllowed: true }, async (fixture) => {
    fixture.interaction.answer = true;
    const started = await checkedOut(fixture);
    await Effect.runPromise(fixture.provide(authorizeStart(started.workspace)));
    expect(fixture.interaction.confirmCalls).toEqual([]);
    const calls = fixture.planCalls.slice(started.planCallCount);
    expect(calls.map(({ options }) => options.purpose)).toContain("create");
    for (const call of calls)
      expect(call).toMatchObject({
        root: fixture.workspaceRoot,
        options: { capabilities: "available", readOnly: true },
        promptAllowed: false,
      });
  }));

test("authorizeStart maps a workspace plan failure to start-failed", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const broken = new LandofileValidationError({
      message: "The workspace Landofile is broken.",
      file: join(fixture.workspaceRoot, ".lando.yml"),
      issues: [],
      remediation: "Fix the Landofile.",
    });
    fixture.setWorkspacePlanError(broken);
    const failure = await Effect.runPromise(Effect.flip(fixture.provide(authorizeStart(started.workspace))));
    expect(failure).toBeInstanceOf(WorkspaceNotStartedError);
    expect(failure).toMatchObject({ reason: "start-failed", message: broken.message });
  }));

test("authorizeStart rewrites a workspace approval failure", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const workspaceApproval = new HostApprovalRequiredError({
      appRoot: fixture.workspaceRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.workspaceRoot, ".lando.ts"), path: [] }],
      message: "This project needs your approval to use your computer.",
      remediation: "Review the listed items, then run `lando app:trust`.",
    });
    fixture.setWorkspacePlanError(workspaceApproval);
    const rewritten = await Effect.runPromise(
      Effect.flip(fixture.provide(authorizeStart(started.workspace))),
    );
    expect(rewritten).toBeInstanceOf(HostApprovalRequiredError);
    expect(rewritten).toMatchObject({
      remediation: `Run \`lando workspace:start ${fixture.workspaceName}\` in a terminal.`,
    });
    expect(rewritten.remediation).not.toContain("app:trust");
  }));

test.each(["activate", "authorizeStart"] as const)(
  "%s ignores the invocation project pin and the body sees the workspace pin",
  (action) =>
    withLocalFixture({}, async (fixture) => {
      const unrelated = await pinProjectApprovalRoot(fixture.parent);
      const started = await checkedOut(fixture);
      const pinned = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        fixture.provide(Effect.provideService(effect, ProjectApprovalRootPin, unrelated));
      if (action === "activate") {
        const completed = await Effect.runPromise(
          pinned(performActivate(started.activateCommand, () => Effect.void)),
        );
        expect(completed.step).toBe("activate");
      } else {
        expect(await Effect.runPromise(pinned(authorizeStart(started.workspace)))).toBeUndefined();
      }
      const calls = fixture.planCalls.slice(started.planCallCount);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.rootPin).not.toBe(unrelated);
        if (call.rootPin === undefined) throw new Error("Expected the body to hold the workspace pin.");
        const proof = await verifyNativeProjectRootPin(call.rootPin, fixture.workspaceRoot);
        expect(proof.root).toBe(fixture.workspaceRoot);
      }
    }),
);

test("authorizeStart refuses host-proxy in the applied plan of a running workspace", () =>
  withLocalFixture({}, async (fixture) => {
    const started = await checkedOut(fixture);
    const service = fixture.hostProxyService();
    fixture.setAppliedPlan({ services: { [service.name]: service } });
    const running = fixture.workspaceState({ ...started.workspace, state: "running" });
    const failure = await Effect.runPromise(Effect.flip(fixture.provide(authorizeStart(running))));
    expect(failure).toBeInstanceOf(WorkspaceNotStartedError);
    expect(failure).toMatchObject({
      reason: "start-failed",
      message:
        "The running workspace's containers have access to lando on the host, which a workspace does not allow.",
      remediation: `Run \`lando workspace:stop ${fixture.workspaceName}\`, then \`lando workspace:start ${fixture.workspaceName}\`.`,
    });
  }));
