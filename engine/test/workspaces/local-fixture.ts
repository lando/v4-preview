import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { HostEnvironment, PathsService, type ProcessRunner, type StateStore } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import type { TargetRequest, TargetState, TargetWorkspace } from "../../src/workspaces/state.ts";
import { worktreePin } from "./target-fixture.ts";

export const commit = "a".repeat(40);
const installationId = "inst_local";
export const scope = { installationId, projectId: "project" } as const;
const machine = { alias: "local", installationId } as const;
const claim = {
  cpus: 2,
  memoryBytes: 4 * 1024 ** 3,
  enforcement: "advisory",
  enforcementReason: "provider-unsupported",
} as const;
const updatedAt = "2026-12-29T10:00:00.000Z";

type TestScope = {
  readonly installationId: string;
  readonly projectId: string;
  readonly offer?: { readonly label: string; readonly generation: string };
};
type TestMachine = { readonly alias: string; readonly installationId: string };
type FixtureServices = StateStore | PathsService | ProcessRunner | PrivateFileAccessService;

const gitEnvironment = (parent: string) => ({
  PATH: process.env.PATH ?? "",
  HOME: join(parent, "home"),
  XDG_CONFIG_HOME: join(parent, "home"),
  GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
});

export const withLocalRoot = <A, E>(
  body: (fixture: {
    readonly root: string;
    readonly home: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly paths: ReturnType<typeof makeLandoPaths>;
    readonly layer: Layer.Layer<FixtureServices>;
  }) => Effect.Effect<A, E, FixtureServices>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "lando-workspace-local-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const physical = yield* Effect.promise(() => realpath(root));
        const home = join(physical, "home");
        yield* Effect.promise(() => mkdir(home, { recursive: true }));
        const env = gitEnvironment(physical);
        const paths = makeLandoPaths({
          userDataRoot: join(physical, "data"),
          userCacheRoot: join(physical, "cache"),
          userConfRoot: join(physical, "conf"),
          env,
        });
        const layer = Layer.mergeAll(
          layerAt(paths.roots),
          Layer.succeed(PathsService, paths),
          Layer.succeed(HostEnvironment, env),
          BunProcessRunner.layer,
          PrivateFileAccessService.layer,
        );
        return yield* Effect.provide(body({ root: physical, home, env, paths, layer }), layer);
      }),
    ),
  );

const createIntent = (
  name: string,
  workspaceId: string,
  requestId: string,
  projectScope: TestScope,
  projectMachine: TestMachine,
): Extract<WorkspaceIntent, { method: "create" }> => ({
  requestId,
  workspaceId,
  name,
  method: "create",
  generation: 0,
  scope: projectScope,
  machine: projectMachine,
  commit,
  noTransfer: true,
  maxTransferBytes: 32 * 1024 ** 2,
});

const createReceipt = (intent: Extract<WorkspaceIntent, { method: "create" }>) => ({
  requestId: intent.requestId,
  workspaceId: intent.workspaceId,
  method: "create" as const,
  delivery: "settled" as const,
  machine: intent.machine,
  workspace: {
    workspaceId: intent.workspaceId,
    name: intent.name,
    project: intent.scope.projectId,
    machine: intent.machine.alias,
    state: "running" as const,
    generation: 1,
    commit: intent.commit,
    branch: intent.name,
    claim,
    expired: false,
    fresh: false,
    observedAt: updatedAt,
  },
  completed: ["checkout", "activate"] as const,
  next: [],
});

const settledCreate = (intent: Extract<WorkspaceIntent, { method: "create" }>): TargetRequest => ({
  intent,
  digest: intentDigest(intent),
  result: { state: "settled", verdict: "succeeded", receipt: createReceipt(intent) },
});

const workspaceRecord = (
  root: string,
  workspaceId: string,
  name: string,
  projectScope: TestScope,
  projectMachine: TestMachine,
  options: {
    readonly state: TargetWorkspace["state"];
    readonly requestId: string;
    readonly checkout: boolean;
    readonly reason?: string;
    readonly held?: boolean;
    readonly generation?: number;
    readonly activation?: boolean;
  },
): TargetWorkspace => ({
  id: workspaceId,
  scope: projectScope,
  name,
  machine: projectMachine.alias,
  repository: worktreePin(join(root, "project")),
  ...(options.checkout ? { checkout: worktreePin(join(root, `tree-${name}`)) } : {}),
  commit,
  claim,
  held:
    options.held ??
    (options.state === "running" || options.state === "creating" || options.state === "starting"),
  state: options.state,
  ...(options.reason === undefined ? {} : { reason: options.reason }),
  generation: options.generation ?? 1,
  currentRequest: options.requestId,
  ...(options.activation === true
    ? { activation: { enforcement: "advisory" as const, trust: "none-required" as const, services: ["app"] } }
    : {}),
  updatedAt,
});

export const targetStateFor = (
  root: string,
  options: {
    readonly name?: string;
    readonly workspaceId?: string;
    readonly createRequestId?: string;
    readonly scope?: TestScope;
    readonly machine?: TestMachine;
    readonly installationId?: string;
    readonly state: TargetWorkspace["state"];
    readonly reason?: string;
    readonly checkout?: boolean;
    readonly liveOwner?: boolean;
    readonly requestId?: string;
  },
): { readonly state: TargetState; readonly workspace: TargetWorkspace; readonly requestId: string } => {
  const name = options.name ?? "one";
  const workspaceId = options.workspaceId ?? name;
  const projectScope = options.scope ?? scope;
  const projectMachine = options.machine ?? machine;
  const targetInstallationId = options.installationId ?? projectScope.installationId;
  const createRequestId = options.createRequestId ?? `create-${name}`;
  const checkout = options.checkout ?? true;
  const create = createIntent(name, workspaceId, createRequestId, projectScope, projectMachine);
  const state = options.state;

  if (state === "creating" || state === "partial") {
    const completed = checkout ? ["checkout" as const] : [];
    const journal = {
      state: state === "partial" ? ("checkpoint" as const) : ("in-flight" as const),
      generation: 1,
      completed,
    };
    const request: TargetRequest = {
      intent: create,
      digest: intentDigest(create),
      result: journal,
    };
    const workspace = workspaceRecord(root, workspaceId, name, projectScope, projectMachine, {
      state,
      requestId: create.requestId,
      checkout,
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    });
    return {
      state: {
        installationId: targetInstallationId,
        workspaces: [workspace],
        requests: [request],
        offers: [],
        tombstones: [],
      },
      workspace,
      requestId: create.requestId,
    };
  }

  if (state === "stopped" || state === "running") {
    const request = settledCreate(create);
    const workspace = workspaceRecord(root, workspaceId, name, projectScope, projectMachine, {
      state,
      requestId: create.requestId,
      checkout,
      held: state === "running",
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    });
    return {
      state: {
        installationId: targetInstallationId,
        workspaces: [workspace],
        requests: [request],
        offers: [],
        tombstones: [],
      },
      workspace,
      requestId: create.requestId,
    };
  }

  const method = state === "starting" ? "start" : state === "stopping" ? "stop" : "remove";
  const requestId = options.requestId ?? `${method}-${name}`;
  const baseIntent = {
    requestId,
    workspaceId,
    name,
    generation: 1,
    scope: projectScope,
    machine: projectMachine,
  };
  const intent: WorkspaceIntent =
    method === "start"
      ? { ...baseIntent, method }
      : method === "stop"
        ? { ...baseIntent, method }
        : { ...baseIntent, method };
  const second: TargetRequest = {
    intent,
    digest: intentDigest(intent),
    result: { state: "in-flight", generation: 2, completed: [] },
  };
  const workspace = workspaceRecord(root, workspaceId, name, projectScope, projectMachine, {
    state,
    requestId,
    checkout,
    generation: 2,
    held: state !== "removing",
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  });
  return {
    state: {
      installationId: targetInstallationId,
      workspaces: [workspace],
      requests: [settledCreate(create), second],
      offers: [],
      tombstones: [],
    },
    workspace,
    requestId,
  };
};
