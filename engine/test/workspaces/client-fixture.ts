import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceMachineError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceInfo, WorkspaceReceipt } from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { type Context, Effect, Layer } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";

export const create = {
  method: "create",
  name: "spike",
  commit: "a".repeat(40),
  maxTransferBytes: 33554432,
  noTransfer: false,
} as const;

export const builder = {
  alias: "builder",
  user: "developer",
  host: "build.example",
  port: 2222,
  hostKey: "SHA256:example",
  installationId: "inst_builder",
  userDataRootIdentity: "data-builder",
  offer: { label: "shop", generation: "offer_1" },
};

export const lost = () =>
  Effect.fail(
    new WorkspaceUncertainError({
      reason: "response-lost",
      message: "Lost reply",
      remediation: "Check status",
    }),
  );

export const offline = () =>
  Effect.fail(
    new WorkspaceMachineError({
      reason: "unreachable",
      message: "Cannot connect",
      remediation: "Check network",
    }),
  );

export const unexpected = () => Effect.die("rejected input reached dispatch");

export const settled = (
  intent: WorkspaceIntent,
  observed: Partial<WorkspaceInfo> = {},
): WorkspaceReceipt => ({
  requestId: intent.requestId,
  workspaceId: intent.workspaceId,
  method: intent.method,
  machine: intent.machine,
  delivery: "settled",
  next: [],
  ...(intent.method !== "remove" && {
    workspace: {
      workspaceId: intent.workspaceId,
      name: intent.name,
      project: intent.scope.projectId,
      machine: intent.machine.alias,
      state: intent.method === "stop" ? "stopped" : "running",
      generation: intent.generation + 1,
      commit: intent.method === "create" ? intent.commit : create.commit,
      expired: false,
      fresh: true,
      ...observed,
    },
  }),
});

export const succeed = (intent: WorkspaceIntent) => Effect.succeed(settled(intent));

const openClient = (root: string, storeContext: Context.Context<StateStore>) =>
  workspaceClient(root).pipe(Effect.provide(storeContext));

type Fixture = {
  readonly open: (clone?: "first" | "second" | "alias") => ReturnType<typeof openClient>;
  readonly path: string;
};

export const onDisk =
  <E>(run: (fixture: Fixture) => Effect.Effect<void, E>) =>
  async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-client-")));
    const data = join(base, "data");
    try {
      await mkdir(join(base, "first"));
      await mkdir(join(base, "second"));
      await symlink(join(base, "first"), join(base, "alias"), "junction");
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const storeContext = yield* Layer.build(
              layerAt({
                userDataRoot: data,
                userCacheRoot: join(data, "cache"),
                userConfRoot: join(data, "conf"),
                systemPluginRoot: join(data, "plugins"),
              }),
            );
            yield* run({
              open: (clone = "first") => openClient(join(base, clone), storeContext),
              path: join(data, "workspaces", "client.json"),
            });
          }),
        ),
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  };
