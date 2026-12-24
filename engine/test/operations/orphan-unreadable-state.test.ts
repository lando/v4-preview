import { expect, test } from "bun:test";
import { unreadableAppliedStateError } from "@lando/container-runtime/applied-state";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { EventError, appliedStateVersionError } from "@lando/sdk/errors";
import { AppId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit } from "effect";
import { executeTeardown } from "../../src/operations/destroy-execute.ts";
import { tearDownOrphans } from "../../src/operations/orphan-teardown.ts";
import { stopOrphans } from "../../src/operations/stop-realizations.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const protectingErrors = {
  damaged: (path: string) =>
    unreadableAppliedStateError({ providerId: plan.provider, path, layout: "per-app" }),
  newer: (path: string) =>
    appliedStateVersionError({
      providerId: plan.provider,
      operation: "applied-state.read",
      path,
      storedVersion: 11,
      supportedVersion: 10,
      scope: "app",
    }),
};

test.each(Object.keys(protectingErrors) as Array<keyof typeof protectingErrors>)(
  "orphan sweep reports %s A and continues removing B",
  async (kind) => {
    const a = AppId.make("damaged-a");
    const protecting = protectingErrors[kind](`${plan.root}/isolated-state/damaged-a.json`);
    const b = AppId.make("readable-b");
    const removed: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      bringDownObserved: (service: Parameters<typeof TestRuntimeProvider.bringDownObserved>[0]) =>
        service.app === a
          ? Effect.fail(protecting)
          : Effect.sync(() => {
              removed.push(service.app);
              return { service: service.service, action: "removed" as const };
            }),
    };
    const harness = makeHarness({
      selectProvider: () => Effect.succeed(provider),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" }),
    });
    const result = await Effect.runPromise(
      tearDownOrphans({
        root: plan.root,
        groups: [a, b].map((appId) => ({
          providerId: plan.provider,
          appId,
          volumes: [],
          services: [
            {
              providerId: plan.provider,
              app: appId,
              appRoot: plan.root,
              service: ServiceName.make("web"),
              status: "running" as const,
              publications: { status: "unknown" as const },
            },
          ],
        })),
        options: { volumes: true, purgeCaches: true },
      }).pipe(Effect.provide(harness.layer)),
    );
    expect(removed).toEqual([b]);
    expect(result.services).toEqual(["web"]);
    expect(result.skipped).toMatchObject([
      { appId: a, kind: "container", resource: "web", errorTag: protecting._tag },
    ]);
    const warnings = harness.events.filter((event) => event._tag === "message.warn");
    expect(warnings).toMatchObject([
      {
        code: "LANDO_RESOURCES_SKIPPED",
        remediation: protecting.remediation,
        context: {
          app: String(a),
          provider: String(plan.provider),
          resources: JSON.stringify([{ kind: "container", id: "web" }]),
        },
      },
    ]);
    expect(warnings[0]?.body).toContain(protecting.message);
  },
);

for (const [operation, run] of [
  ["remove", (input: Parameters<typeof tearDownOrphans>[0]) => tearDownOrphans(input).pipe(Effect.asVoid)],
  ["stop", (input: Parameters<typeof stopOrphans>[0]) => stopOrphans(input).pipe(Effect.asVoid)],
] as const) {
  test(`orphan ${operation} surfaces a protected-state warning publish failure as a cleanup defect`, async () => {
    const protecting = protectingErrors.newer(`${plan.root}/isolated-state/protected.json`);
    const publicationFailure = new EventError({
      event: "message.warn",
      message: "Warning subscriber failed.",
      remediation: "Repair the subscriber.",
    });
    const provider = { ...TestRuntimeProvider, bringDownObserved: () => Effect.fail(protecting) };
    const harness = makeHarness({
      selectProvider: () => Effect.succeed(provider),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" }),
      onPublish: (event) =>
        event._tag === "message.warn" && event.code === "LANDO_RESOURCES_SKIPPED"
          ? Effect.fail(publicationFailure)
          : Effect.void,
    });
    const input = {
      root: plan.root,
      groups: [
        {
          providerId: plan.provider,
          appId: plan.id,
          volumes: [],
          services: [
            {
              providerId: plan.provider,
              app: plan.id,
              appRoot: plan.root,
              service: ServiceName.make("web"),
              status: "running",
              publications: { status: "unknown" },
            },
          ],
        },
      ],
      options: { volumes: false, purgeCaches: false },
    } as const;

    const exit = await Effect.runPromiseExit(run(input).pipe(Effect.provide(harness.layer)));

    if (Exit.isSuccess(exit)) throw new TypeError("Expected warning publication to fail the operation");
    expect(
      exit.cause.reasons.filter(Cause.isDieReason).map((reason) => ({
        defect: reason.defect,
        role: Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
      })),
    ).toEqual([{ defect: publicationFailure, role: "cleanup" }]);
  });
}

test("destroy names a protected container once when both cleanups leave it in place", async () => {
  const protecting = protectingErrors.damaged(`${plan.root}/isolated-state/protected.json`);
  const provider = {
    ...TestRuntimeProvider,
    bringDownObserved: () => Effect.fail(protecting),
    cleanupOwnedResources: () =>
      Effect.succeed({
        servicesRemoved: [],
        networksRemoved: 0,
        volumesRemoved: { data: 0, cache: 0 },
        skipped: [
          { appId: plan.id, kind: "container" as const, resource: "lando-web-1", reason: protecting.message },
        ],
      }),
  };
  const harness = makeHarness({
    selectProvider: () => Effect.succeed(provider),
    resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" }),
  });
  const result = await Effect.runPromise(
    executeTeardown({
      evidence: "orphans",
      root: plan.root,
      name: plan.name,
      refs: [{ kind: "user", id: plan.id, root: plan.root }],
      applied: undefined,
      authored: undefined,
      retained: undefined,
      target: undefined,
      groups: [
        {
          providerId: plan.provider,
          appId: plan.id,
          volumes: [],
          services: [
            {
              providerId: plan.provider,
              app: plan.id,
              appRoot: plan.root,
              service: ServiceName.make("web"),
              nativeName: "lando-web-1",
              status: "running",
              publications: { status: "unknown" },
            },
          ],
        },
      ],
      inventory: [
        {
          appRoot: plan.root,
          ownerKey: appIdentityKey("owner", plan.root),
          providerId: plan.provider,
          appIds: [plan.id],
        },
      ],
      snapshots: [],
      workers: [],
      otherProviderWorkers: [],
      leftoverRoots: [],
      recordRoots: [],
      followUpOrphans: false,
      options: {},
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(result.skipped).toMatchObject([{ appId: plan.id, kind: "container", resource: "lando-web-1" }]);
});
