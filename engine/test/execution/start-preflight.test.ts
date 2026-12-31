import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { makeLandoPaths } from "@lando/paths";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import { AbsolutePath, type LandofileEvents, appIdentityKey } from "@lando/sdk/schema";
import { PathsService, ProcessRunner, ShellRunner } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit, Layer, Option, Stream } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";
import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { plannedAppTarget } from "../../src/landofile/app-resolution.ts";
import { HeldAppLockKeys } from "../../src/operations/app-mutation-lock.ts";
import { withEventsPlan, withProjectEvents } from "../../src/planner/effective-events.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import { attachInvocationAuthority } from "../../src/planner/invocation-authority.ts";
import { ProjectApprovals } from "../../src/project-approval/authorize.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { plan as basePlan, makeHarness } from "../operations/start-progress-topology-support.ts";

test.each([
  "denied",
  "pre-init",
  "post-init",
  "pre-start",
  "skipped",
  "unknown",
  "allowed",
  "inactive",
  "unrelated",
  "absent",
  "recheck",
  "replan",
] as const)("captured app start preflights known host hooks (%s)", async (mode) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "lando-start-preflight-")));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const root = AbsolutePath.make(directory);
  const tooling = {
    child: { service: "web", cmd: "fixture-container" },
    leaf: { service: ":host", cmd: "fixture-host" },
  };
  const direct = mode === "pre-init" || mode === "post-init" || mode === "pre-start";
  const events: LandofileEvents = direct
    ? { [mode]: [{ service: ":host", cmd: "fixture-direct" }] }
    : {
        "post-start": [{ lando: mode === "unknown" ? "app:unknown-script" : "app:child" }],
        [mode === "unrelated" ? "pre-other" : "pre-child"]: [{ task: "leaf", if: mode !== "inactive" }],
      };
  const base = makeExecutableAppPlanFixture({
    ...basePlan,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: basePlan.name },
  });
  const compiled =
    mode === "skipped"
      ? withEventsPlan(base, {
          "pre-start": [
            {
              source: "host",
              sourceIndex: 0,
              status: "skipped",
              step: { service: ":host", cmd: "fixture-skipped" },
            },
          ],
        })
      : withProjectEvents(base, events);
  const plan = attachInvocationAuthority(attachEffectiveTooling(compiled, tooling), {
    sites: authoredInvocationSites({ tooling }, join(root, ".lando.yml")),
  });
  const effects: string[] = [];
  const decisions: { kind: string; locked: boolean }[] = [];
  const rejected = new ExecutionPolicyError({
    message: "Fixture host operation denied.",
    remediation: "Use an allowed fixture.",
  });
  const firstProviderSelection = new Error("fixture reached provider selection");
  const block = (effect: string, reason: Error = new Error(`unexpected fixture ${effect}`)) =>
    Effect.sync(() => effects.push(effect)).pipe(Effect.andThen(Effect.die(reason)));
  const harness = makeHarness({
    plannedApp: plan,
    appliedPlans: [],
    readAppliedPlanStrict: () =>
      Effect.sync(() => {
        effects.push("placement");
        return undefined;
      }),
    selectProvider: () => block("provider", firstProviderSelection),
    onBuild: () => effects.push("build"),
    onBuildApp: () => effects.push("build-app"),
    secretStore: {
      id: "fixture",
      get: () => block("secret retrieval"),
      has: () => block("secret probe"),
      list: block("secret list"),
    },
  });
  const paths = makeLandoPaths({ userDataRoot: harness.userDataRoot });
  const runtimeLayer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(PathsService, {
      ...paths,
      get roots() {
        effects.push("lock paths");
        return paths.roots;
      },
    }),
    Layer.succeed(ProjectApprovals, () => block("approval")),
    Layer.succeed(EventCommandExecutor, { run: () => block("hook") }),
    Layer.succeed(ProcessRunner, {
      run: () => block("process"),
      stream: () => Stream.fromEffect(block("process stream")),
      streamWithExit: () => Stream.fromEffect(block("process exit stream")),
    }),
    Layer.succeed(ShellRunner, {
      exec: () => block("shell"),
      run: () => block("shell"),
      runScript: () => block("shell"),
      interactive: () => block("shell"),
    }),
  );
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const document = { name: plan.name, events, tooling };
        const landofile = yield* compileTestLandofile(document, root);
        const target = plannedAppTarget(mode === "replan" ? { ...plan, events: {} } : plan, landofile, {
          capabilities: mode === "replan" ? "available" : "live",
          purpose: "create",
        });
        const context = yield* Layer.build(runtimeLayer);
        const runtime = Context.makeUnsafe<AppHandleRuntimeServices>(new Map(context.mapUnsafe));
        const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
        const app = makeAppHandle(target, runtime, appOperations, lifecycle);
        const start = app.start();
        if (mode === "absent") return yield* start;
        return yield* start.pipe(
          Effect.provideService(ExecutionAdmission, {
            authorizeSecret: () => block("secret authorization"),
            authorizeHost: () => block("host dispatch"),
            preflightHost: (kind) =>
              Effect.gen(function* () {
                const locked = (yield* HeldAppLockKeys).size > 0;
                decisions.push({ kind, locked });
                if (mode !== "allowed" && (mode !== "recheck" || locked)) return yield* rejected;
              }),
          }),
        );
      }),
    ),
  );
  const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty;
  if (mode === "unknown") {
    expect(effects).toEqual([]);
    expect(decisions).toEqual([]);
    expect(Cause.findErrorOption(cause)).toMatchObject({
      _tag: "Some",
      value: { _tag: "ExecutionPolicyError" },
    });
  } else if (mode === "denied" || direct) {
    expect({ effects, decisions, failure: Cause.findErrorOption(cause) }).toEqual({
      effects: [],
      decisions: [{ kind: "host-shell", locked: false }],
      failure: Option.some(rejected),
    });
  } else if (mode === "recheck" || mode === "replan") {
    expect(decisions).toEqual([
      ...(mode === "recheck" ? [{ kind: "host-shell", locked: false }] : []),
      { kind: "host-shell", locked: true },
    ]);
    expect(effects).toEqual(["lock paths"]);
    expect(Cause.findErrorOption(cause)).toEqual(Option.some(rejected));
  } else {
    expect(cause.reasons.filter(Cause.isDieReason).map(({ defect }) => defect)).toEqual([
      firstProviderSelection,
    ]);
    expect(effects).toEqual(["lock paths", "placement", "placement", "provider"]);
    expect(decisions).toEqual(
      mode === "allowed"
        ? [
            { kind: "host-shell", locked: false },
            { kind: "host-shell", locked: true },
          ]
        : [],
    );
  }
});
