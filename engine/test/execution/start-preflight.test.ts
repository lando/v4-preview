import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { makeLandoPaths } from "@lando/paths";
import type { StartAppOptions } from "@lando/sdk/app";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import {
  AbsolutePath,
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  type LandofileEvents,
  PortablePath,
  type SecretFileSource,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { PathsService, ProcessRunner, ShellRunner } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit, Layer, Option, Schema, Stream } from "effect";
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
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { plan as basePlan, makeHarness, web } from "../operations/start-progress-topology-support.ts";

const makeStartFixture = (plan: AppPlan) => {
  const effects: string[] = [];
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
    inspect: () => block("inspection"),
    onApply: () => block("apply"),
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
  const capture = Effect.fnUntraced(function* (document: unknown, captured: AppPlan) {
    const landofile = yield* compileTestLandofile(document, plan.root);
    const target = plannedAppTarget(captured, landofile, {
      capabilities: captured === plan ? "live" : "available",
      purpose: "create",
    });
    const context = yield* Layer.build(runtimeLayer);
    const runtime = Context.makeUnsafe<AppHandleRuntimeServices>(new Map(context.mapUnsafe));
    const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
    return makeAppHandle(target, runtime, appOperations, lifecycle);
  });
  return {
    capture,
    effects,
    firstProviderSelection,
    block,
    run: (
      document: unknown,
      captured: AppPlan,
      admission: typeof ExecutionAdmission.Service,
      options?: StartAppOptions,
    ) =>
      Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            const start = (yield* capture(document, captured)).start(options);
            return yield* admission === undefined
              ? start
              : start.pipe(Effect.provideService(ExecutionAdmission, admission));
          }),
        ),
      ),
  };
};

const startRoot = () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "lando-start-preflight-")));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return AbsolutePath.make(directory);
};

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
  const root = startRoot();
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
  const decisions: { kind: string; locked: boolean }[] = [];
  const rejected = new ExecutionPolicyError({
    message: "Fixture host operation denied.",
    remediation: "Use an allowed fixture.",
  });
  const { effects, firstProviderSelection, block, run } = makeStartFixture(plan);
  const exit = await run(
    { name: plan.name, events, tooling },
    mode === "replan" ? { ...plan, events: {} } : plan,
    mode === "absent"
      ? undefined
      : {
          authorizeSecret: () => block("secret authorization"),
          authorizeHost: () => block("host dispatch"),
          preflightHost: (kind) =>
            Effect.gen(function* () {
              const locked = (yield* HeldAppLockKeys).size > 0;
              decisions.push({ kind, locked });
              if (mode !== "allowed" && (mode !== "recheck" || locked)) return yield* rejected;
            }),
        },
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

const runtimeReference = "FIXTURE_SERVICE_REFERENCE";
const boundReference = "FIXTURE_BOUND_REFERENCE";
const fileReference = "FIXTURE_FILE_VALUE_REFERENCE";
const buildReference = "FIXTURE_BUILD_VALUE_REFERENCE";
const dependencyReference = "FIXTURE_DEPENDENCY_REFERENCE";
const unrelatedReference = "FIXTURE_UNRELATED_REFERENCE";
const pullOnlyReference = "FIXTURE_PULL_ONLY_REFERENCE";

const ref = (reference: string) => ({ _tag: "SecretRef" as const, reference });
const valueSource = (reference: string): SecretFileSource => ({ kind: "value", value: ref(reference) });
const permissions = { uid: 0, gid: 0, mode: 0o400 };
const buildSecret = (name: string, source: SecretFileSource) => ({ name, id: name, source, ...permissions });
const secretFile = (name: string, source: SecretFileSource) => ({
  name,
  target: PortablePath.make(`/run/secrets/${name}`),
  source,
  ...permissions,
});

test.each([
  ["allowed", undefined],
  ["runtime-host", undefined],
  ["build-host", undefined],
  ["absent", undefined],
  ["ref", runtimeReference],
  ["bound", boundReference],
  ["secret-file", fileReference],
  ["build", buildReference],
  ["closed", runtimeReference],
  ["recheck", runtimeReference],
  ["replan", runtimeReference],
  ["new-service", runtimeReference],
  ["selected", unrelatedReference],
  ["dependency", dependencyReference],
  ["parked", runtimeReference],
  ["idle-job", dependencyReference],
  ["reconcile-job", dependencyReference],
  ["pull-only", pullOnlyReference],
] as const)("captured app start preflights known environment references (%s)", async (mode, deny) => {
  const root = startRoot();
  const dependency = makeServicePlanFixture({
    name: ServiceName.make("fixture-dependency"),
    extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "npm", consumers: [web.name] } },
    environment: { INPUT: ref(dependencyReference) },
  });
  const unrelated = makeServicePlanFixture({
    name: ServiceName.make("fixture-unrelated"),
    environment: { INPUT: ref(unrelatedReference) },
  });
  const service = makeServicePlanFixture({
    ...web,
    dependsOn: [{ service: dependency.name, condition: "service_started", required: true }],
    artifact:
      mode === "pull-only"
        ? { kind: "ref", ref: "fixture:latest" }
        : { kind: "build", context: root, specInline: "FROM scratch" },
    environment: {
      FIRST: ref(runtimeReference),
      SECOND: { _tag: "BoundText", parts: ["sentinel:", { reference: boundReference, encoding: "raw" }] },
    },
    secretFiles: [
      secretFile("value", valueSource(fileReference)),
      ...(mode === "runtime-host" || mode === "absent"
        ? [
            secretFile("file-source", {
              kind: "file",
              path: AbsolutePath.make(join(root, "absent-fixture")),
            }),
            secretFile("env-source", { kind: "environment", variable: "FIXTURE_ENV_SOURCE" }),
          ]
        : []),
    ],
    buildSecrets: [
      buildSecret("value", valueSource(mode === "pull-only" ? pullOnlyReference : buildReference)),
      ...(mode === "build-host" || mode === "absent" || mode === "pull-only"
        ? [
            buildSecret("file-source", {
              kind: "file",
              path: AbsolutePath.make(join(root, "absent-build-fixture")),
            }),
            buildSecret("env-source", { kind: "environment", variable: "FIXTURE_BUILD_ENV_SOURCE" }),
          ]
        : []),
    ],
  });
  const plan = makeExecutableAppPlanFixture({
    ...basePlan,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: basePlan.name },
    services: { [service.name]: service, [dependency.name]: dependency, [unrelated.name]: unrelated },
  });
  const { effects, firstProviderSelection, run } = makeStartFixture(plan);
  const decisions: { reference: string; locked: boolean }[] = [];
  const rejected =
    mode === "closed"
      ? new ExecutionSessionClosedError({
          message: "Fixture session closed.",
          remediation: "Open a fixture.",
        })
      : new ExecutionPolicyError({
          message: "Fixture reference denied.",
          remediation: "Use an allowed fixture.",
        });
  const selected =
    mode === "selected" || mode === "dependency" || mode === "parked" || mode === "new-service";
  const captured =
    mode === "replan"
      ? { ...plan, services: { ...plan.services, [service.name]: { ...service, environment: {} } } }
      : mode === "new-service"
        ? { ...plan, primaryService: unrelated.name, services: { [unrelated.name]: unrelated } }
        : plan;
  const exit = await run(
    { name: plan.name },
    captured,
    mode === "absent"
      ? undefined
      : {
          authorizeSecret: (reference) =>
            Effect.gen(function* () {
              const locked = (yield* HeldAppLockKeys).size > 0;
              decisions.push({ reference, locked });
              if (reference === deny && (mode !== "recheck" || locked)) return yield* rejected;
            }),
        },
    mode === "idle-job" || mode === "reconcile-job"
      ? { services: [dependency.name], reconcile: mode === "reconcile-job" }
      : selected
        ? { services: [service.name], park: mode === "parked" }
        : undefined,
  );
  const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty;
  if (mode === "runtime-host" || mode === "build-host") {
    expect(effects).toEqual([]);
    expect(Cause.findErrorOption(cause)).toMatchObject({ value: { _tag: "ExecutionPolicyError" } });
    return;
  }
  if (deny !== undefined && mode !== "selected" && mode !== "pull-only" && mode !== "idle-job") {
    const underLock = mode === "recheck" || mode === "replan" || mode === "new-service";
    expect({ effects, lastDecision: decisions.at(-1), failure: Cause.findErrorOption(cause) }).toEqual({
      effects: underLock ? ["lock paths"] : [],
      lastDecision: { reference: deny, locked: underLock },
      failure: Option.some(rejected),
    });
    expect(
      decisions.filter(({ reference, locked }) => reference === deny && locked === underLock),
    ).toHaveLength(1);
  } else {
    expect(cause.reasons.filter(Cause.isDieReason).map(({ defect }) => defect)).toEqual([
      firstProviderSelection,
    ]);
    expect(effects).toEqual(["lock paths", "placement", "placement", "provider"]);
  }

  if (mode === "allowed" || mode === "selected" || mode === "pull-only") {
    const expected = [runtimeReference, boundReference, fileReference, dependencyReference];
    if (mode !== "pull-only") expected.push(buildReference);
    if (!selected) expected.push(unrelatedReference);
    for (const locked of [false, true]) {
      const actual = decisions
        .filter((decision) => decision.locked === locked)
        .map(({ reference }) => reference);
      expect(actual.sort()).toEqual([...expected].sort());
    }
  } else if (mode === "absent" || mode === "idle-job") {
    expect(decisions).toEqual([]);
  }
});

test.each([
  ["host hook", undefined, "Host execution"],
  ["environment", undefined, "secret reference"],
  ["file", undefined, "secret reference"],
  ["build", undefined, "secret reference"],
  ["absolute bind", "absolute", "mount"],
  ["replanned bind", "absolute", "mount"],
  ["unverified bind", "absolute", "mount"],
  ["app-relative bind", "app", "mount"],
  ["parent-relative bind", "parent", "mount"],
  ["legacy bind", "absolute", undefined],
  ["allowed", undefined, undefined],
] as const)(
  "issuing owner preflights captured start before provider selection (%s)",
  async (mode, bind, reason) => {
    const root = startRoot();
    const events: LandofileEvents = { "post-start": [{ service: ":host", cmd: "fixture-hook" }] };
    const service = makeServicePlanFixture({
      ...web,
      // A source grant alone does not authorize a host bind.
      mounts:
        bind !== undefined
          ? [
              {
                type: "bind",
                source: bind === "parent" ? startRoot() : root,
                ...(bind === "absolute" ? {} : { relativeTo: "app" as const }),
                target: PortablePath.make("/fixture"),
                readOnly: true,
                realization: "passthrough",
                origin: "authored",
              },
            ]
          : [],
      environment: { INPUT: ref(runtimeReference) },
      secretFiles: [secretFile("runtime", valueSource(fileReference))],
      artifact: { kind: "build", context: root, specInline: "FROM scratch" },
      buildSecrets: [buildSecret("build", valueSource(buildReference))],
    });
    const plan = withProjectEvents(
      makeExecutableAppPlanFixture({
        ...basePlan,
        root,
        identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: basePlan.name },
        services: { [service.name]: service },
      }),
      events,
    );
    const grants = { environment: runtimeReference, file: fileReference, build: buildReference };
    const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot: root,
      policy: {
        operations: ["lifecycle", "service", "hooks", ...(mode === "host hook" ? [] : ["host-shell"])],
        sourceRoots: [root],
        ...(mode === "unverified bind" ? { allowAbsoluteMounts: true, mountRoots: [root] } : {}),
        mutableEnvironments: [{ kind: "borrowed", appId: plan.id }],
        secretReferences: Object.entries(grants)
          .filter(([name]) => name !== mode)
          .map(([, reference]) => reference),
      },
    });
    const captured =
      mode === "replanned bind"
        ? { ...plan, services: { [service.name]: { ...service, mounts: [] } } }
        : plan;
    const fixture = makeStartFixture(plan);
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fixture.capture({ name: plan.name, events }, captured);
          if (mode === "legacy bind") return yield* handle.start();
          const owner = yield* retainExecutionOwner(options, () => handle.start());
          return yield* owner.invoke({ name: "start" }, undefined);
        }),
      ),
    );
    if (!Exit.isFailure(exit)) throw Error("fixture must stop before provider work");
    if (reason === undefined) {
      // The fake registry deliberately stops here. No environment is bound.
      expect(exit.cause.reasons.filter(Cause.isDieReason).map((r) => r.defect)).toEqual([
        fixture.firstProviderSelection,
      ]);
      expect(fixture.effects).toEqual(["lock paths", "placement", "placement", "provider"]);
    } else {
      expect(fixture.effects).toEqual(mode === "replanned bind" ? ["lock paths"] : []);
      expect(Cause.findErrorOption(exit.cause)).toMatchObject({
        value: {
          _tag: "ExecutionPolicyError",
          message: expect.stringContaining(reason),
        },
      });
    }
  },
);
