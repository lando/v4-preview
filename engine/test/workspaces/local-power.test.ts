import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import {
  LandofileValidationError,
  ProviderUnavailableError,
  ProxyError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { AbsolutePath, AppId, appIdentityKey } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { workspaceFolder } from "../../src/workspaces/folder.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

const services = "  web:\n    type: nginx\n";
const smallClaim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };

const open = (fixture: LocalFixture) => Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces);

const interrupt = async <A, E>(operation: Effect.Effect<A, E>, reached: Deferred.Deferred<void>) => {
  const fiber = Effect.runFork(operation);
  try {
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("10 seconds")));
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
};

const pause = (reached: Deferred.Deferred<void>) =>
  Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));

test.each(["drained", "unproven drain"] as const)("an interrupted stop resumes with %s", (scenario) => {
  const reached = Deferred.makeUnsafe<void>();
  let blocked = true;
  let redirectFolder = Effect.void;
  return withLocalFixture(
    {
      services,
      routes: false,
      beforeBringDown: Effect.suspend(() => (blocked ? pause(reached) : Effect.void)),
      beforeRemoveRoutes: Effect.suspend(() => redirectFolder),
    },
    async (fixture) => {
      const local = await Effect.runPromise(fixture.provide(open(fixture)));
      const workspace = fixture.workspaceName;
      const { receipt: created } = await Effect.runPromise(
        fixture.provide(local.create({ name: workspace, ...smallClaim })),
      );
      await interrupt(fixture.provide(local.stop({ workspace })), reached);
      const rows = await Effect.runPromise(
        fixture.provide(Effect.flatMap(workspaceClient(fixture.projectRoot), (client) => client.list)),
      );
      const requestId = rows.find(({ name }) => name === workspace)?.pendingRequests[0]?.requestId;
      if (requestId === undefined) throw new Error("The interrupted stop is not available to resume.");

      blocked = false;
      if (scenario === "unproven drain") {
        const root = created.workspace?.directory;
        if (root === undefined) throw new Error("The workspace did not publish a checkout.");
        redirectFolder = Effect.promise(async () => {
          await mkdir(join(fixture.parent, "empty"));
          await rename(root, `${root}-moved`);
          await symlink(join(fixture.parent, "empty"), root, "junction");
        });
        const failed = await Effect.runPromiseExit(fixture.provide(local.stop({ requestId })));
        if (Exit.isSuccess(failed)) throw new Error("The resumed stop settled without drain proof.");
        const { error, workspaceReceipt } = failureOutcomeFromCause(failed.cause);
        if (!(error instanceof WorkspaceUncertainError)) throw error;
        const receipt = workspaceReceipt ?? error.context?.receipt;
        expect(receipt).toMatchObject({
          requestId,
          delivery: "unfinished",
          completed: ["stop"],
          workspace: { state: "partial", generation: 2, claim: smallClaim },
        });
        return;
      }
      const { receipt } = await Effect.runPromise(fixture.provide(local.stop({ requestId })));

      expect(receipt).toMatchObject({
        requestId,
        delivery: "settled",
        completed: ["stop"],
        workspace: { state: "stopped", generation: 2 },
      });
      expect(receipt.workspace?.claim).toBeUndefined();
    },
  );
});

test.each(["create", "start", "stop"] as const)(
  "one fresh workspace command recovers an interrupted %s without a preceding user status query",
  (method) => {
    const reached = Deferred.makeUnsafe<void>();
    const workspace = "fix-cart";
    let armed = method === "create";
    return withLocalFixture(
      {
        services,
        routes: false,
        onApply: (phase) => (phase === "before" && armed && method !== "stop" ? pause(reached) : Effect.void),
        beforeBringDown: Effect.suspend(() => (armed && method === "stop" ? pause(reached) : Effect.void)),
      },
      async (fixture) => {
        const local = await Effect.runPromise(fixture.provide(open(fixture)));
        const create = fixture.provide(local.create({ name: workspace, ...smallClaim }));
        let generation = 2;
        if (method === "create") {
          await interrupt(create, reached);
        } else {
          await Effect.runPromise(create);
          if (method === "start") {
            await Effect.runPromise(fixture.provide(local.stop({ workspace })));
            generation = 4;
          } else {
            generation = 3;
          }
          armed = true;
          await interrupt(fixture.provide(local[method]({ workspace })), reached);
        }
        armed = false;
        const saved = await Effect.runPromise(
          fixture.provide(
            Effect.flatMap(workspaceClient(fixture.projectRoot), (client) => client.lookup(workspace)),
          ),
        );
        expect(saved.info.generation).toBe(method === "create" ? undefined : generation - 2);
        const recovered = await Effect.runPromise(
          fixture.provide(method === "create" ? local.start({ workspace }) : local.stop({ workspace })),
        );
        expect(recovered.receipt).toMatchObject({
          delivery: "settled",
          workspace: {
            name: workspace,
            state: method === "create" ? "running" : "stopped",
            generation,
          },
        });
        expect(recovered.receipt.workspace?.directory).toBeDefined();
        if (method !== "create") expect(recovered.receipt.workspace?.claim).toBeUndefined();
      },
    );
  },
);

test("stopping a failed checkout settles without stopping the app in a foreign folder", () =>
  withLocalFixture({}, async (fixture) => {
    const { workspaceName, projectRoot, commit } = fixture;
    const local = await Effect.runPromise(fixture.provide(open(fixture)));
    fixture.setProjectPlanError(
      new LandofileValidationError({
        file: join(projectRoot, ".lando.yml"),
        issues: [],
        message: "The Landofile changed after the request was sent.",
        remediation: "Fix the Landofile.",
      }),
    );
    const run = Effect.gen(function* () {
      const client = yield* workspaceClient(projectRoot);
      return yield* client.mutate(
        {
          method: "create",
          name: workspaceName,
          commit,
          noTransfer: true,
          maxTransferBytes: 8192,
          ...smallClaim,
        },
        (intent) => fixture.run(intent),
      );
    });
    const failed = await Effect.runPromiseExit(fixture.provide(run));
    if (Exit.isSuccess(failed)) throw new Error("The checkout unexpectedly succeeded.");
    const { workspaceReceipt } = failureOutcomeFromCause(failed.cause);
    if (workspaceReceipt === undefined) throw new Error("No failed-checkout receipt.");
    expect(workspaceReceipt.workspace).toMatchObject({ state: "partial" });
    expect(workspaceReceipt.completed).toEqual([]);
    const folder = AbsolutePath.make(
      workspaceFolder(projectRoot, workspaceName, workspaceReceipt.workspaceId),
    );
    await mkdir(folder, { recursive: true });
    const web = makeServicePlanFixture({ artifact: { kind: "ref", ref: "nginx:alpine" } });
    const foreign = makeExecutableAppPlanFixture({
      id: AppId.make("foreign"),
      root: folder,
      identity: { appRoot: folder, ownerKey: appIdentityKey("owner", folder) },
      services: { [web.name]: web },
    });
    const provider = await Effect.runPromise(
      fixture.provide(RuntimeProviderRegistry.use((registry) => registry.select(foreign))),
    );
    await Effect.runPromise(Effect.scoped(provider.apply(foreign, { reconcile: false })));

    const { receipt } = await Effect.runPromise(fixture.provide(local.stop({ workspace: workspaceName })));
    expect(receipt).toMatchObject({
      delivery: "settled",
      completed: ["stop"],
      workspace: { state: "stopped" },
    });
    expect(receipt.workspace?.claim).toBeUndefined();
    expect(receipt.workspace?.directory).toBeUndefined();
    expect(await Effect.runPromise(provider.list({ app: foreign.id }))).toMatchObject([
      { service: web.name, status: "running" },
    ]);
  }));

test.each(["provider", "router"] as const)(
  "stop reports the %s failure without recording a verdict",
  (kind) => {
    const provider = new ProviderUnavailableError({
      providerId: "test",
      operation: "stop",
      message: "The provider lost its connection.",
      remediation: "Reconnect the provider.",
    });
    const router = new ProxyError({
      proxyId: "test",
      message: "The router did not acknowledge withdrawal.",
      remediation: "Restore router access.",
    });
    let withdrawalBlocked = kind === "router";
    return withLocalFixture(
      {
        services,
        routes: false,
        beforeBringDown: kind === "provider" ? Effect.fail(provider) : Effect.void,
        beforeRemoveRoutes: Effect.suspend(() => (withdrawalBlocked ? Effect.fail(router) : Effect.void)),
      },
      async (fixture) => {
        const workspace = fixture.workspaceName;
        const local = await Effect.runPromise(fixture.provide(open(fixture)));
        const created = await Effect.runPromise(
          fixture.provide(local.create({ name: workspace, ...smallClaim })),
        );
        const failure = await Effect.runPromiseExit(fixture.provide(local.stop({ workspace })));
        if (Exit.isSuccess(failure)) throw new Error("The stop unexpectedly succeeded.");
        const outcome = failureOutcomeFromCause(failure.cause);
        const expected = kind === "provider" ? provider : router;
        expect(outcome.error).toMatchObject({
          _tag: expected._tag,
          message: expected.message,
          remediation: expected.remediation,
        });
        expect(outcome.workspaceReceipt).toMatchObject({
          delivery: "unfinished",
          completed: [],
          workspace: {
            state: "partial",
            directory: created.receipt.workspace?.directory,
          },
          next: expect.arrayContaining([
            expect.objectContaining({
              kind: "resume",
              id: "apps:workspace:stop",
              flags: { request: outcome.workspaceReceipt?.requestId },
            }),
          ]),
        });
        // The router is asked only after the app has stopped, so that failure leaves nothing to claim.
        const claim = outcome.workspaceReceipt?.workspace?.claim;
        if (kind === "provider") expect(claim).toMatchObject(smallClaim);
        else expect(claim).toBeUndefined();
        const client = workspaceClient(fixture.projectRoot);
        const row = await Effect.runPromise(
          fixture.provide(Effect.flatMap(client, (value) => value.lookup(workspace))),
        );
        const status = await Effect.runPromise(
          fixture.provide(
            Effect.flatMap(client, (value) =>
              value.status(workspace, (query) => fixture.target.status({ origin: fixture.origin, ...query })),
            ),
          ),
        );
        expect(status.pending).toMatchObject({ method: "stop", delivery: "unfinished" });
        expect(status.pending?.outcome).toBeUndefined();
        expect(row.info.generation).toBe(2);
        if (kind === "router") {
          withdrawalBlocked = false;
          const retried = await Effect.runPromise(fixture.provide(local.stop({ workspace })));
          expect(retried.receipt.workspace?.state).toBe("stopped");
          expect(retried.receipt.workspace?.claim).toBeUndefined();
        }
      },
    );
  },
);

test("replaying settled workspace power requests does not query status", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const workspace = fixture.workspaceName;
    const local = await Effect.runPromise(fixture.provide(open(fixture)));
    await Effect.runPromise(fixture.provide(local.create({ name: workspace, ...smallClaim })));
    const { receipt } = await Effect.runPromise(fixture.provide(local.stop({ workspace })));
    const observations = fixture.observeCalls();
    for (const selector of [workspace, receipt.workspaceId]) {
      const replay = await Effect.runPromise(
        fixture.provide(local.stop({ workspace: selector, requestId: receipt.requestId })),
      );
      expect(replay.receipt).toEqual(receipt);
    }
    const mismatch = await Effect.runPromise(
      Effect.flip(fixture.provide(local.stop({ workspace: "different", requestId: receipt.requestId }))),
    );
    expect(mismatch).toMatchObject({ _tag: "WorkspaceRequestError", reason: "intent-changed" });
    expect(fixture.observeCalls()).toBe(observations);

    const started = await Effect.runPromise(fixture.provide(local.start({ workspace })));
    const sinceStart = fixture.observeCalls();
    const replay = await Effect.runPromise(
      fixture.provide(local.start({ requestId: started.receipt.requestId })),
    );
    expect(replay.receipt).toEqual(started.receipt);
    // The replay still reads receipt details (URLs); it never queries status.
    expect(fixture.observeCalls() - sinceStart).toBe(1);
  }));

test.each(["missing", "replaced"])("start and stop refuse a %s workspace folder", (problem) =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const local = await Effect.runPromise(fixture.provide(open(fixture)));
    const workspace = fixture.workspaceName;
    const { receipt } = await Effect.runPromise(
      fixture.provide(local.create({ name: workspace, ...smallClaim })),
    );
    const folder = receipt.workspace?.directory;
    if (folder === undefined) throw new Error("The workspace has no folder.");
    await rename(folder, `${folder}-moved`);
    if (problem === "replaced") await mkdir(folder);
    for (const method of ["stop", "start"] as const) {
      const error = await Effect.runPromise(Effect.flip(fixture.provide(local[method]({ workspace }))));
      expect(error).toMatchObject({
        message: expect.stringContaining(`folder is ${problem}`),
        remediation: expect.stringContaining(`lando workspace:remove ${workspace}`),
      });
    }
  }),
);
