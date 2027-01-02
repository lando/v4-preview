import { type AbsolutePath, AppId, ProviderId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { AppPlanner, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeAppliedAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Deferred, Effect, Layer, Stream } from "effect";

export const makeIssuedProvider = (root: AbsolutePath) => {
  const counts = { dispatch: 0, exits: 0 };
  const pause = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  let pending = false;
  const engineIdentity = Object.freeze({ fingerprint: "fixture-storage", endpoint: "fixture" });
  const base = makeTestRuntimeProvider();
  const web = ServiceName.make("web");
  const applied = makeAppliedAppPlanFixture({
    id: AppId.make("issued"),
    name: "issued",
    slug: "issued",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: ProviderId.make(base.id),
    engineIdentity,
    services: { [web]: makeServicePlanFixture({ name: web, user: "fixture" }) },
  });
  const unexpected = () => Effect.die("Unexpected planning or provider operation");
  const provider = Object.freeze(
    RuntimeProvider.of({
      ...base,
      engineIdentity,
      apply: unexpected,
      bringDown: unexpected,
      exec: unexpected,
      execStream: (target, spec) => {
        counts.dispatch++;
        if (
          target.app !== applied.id ||
          target.plan !== applied ||
          target.service !== web ||
          target.user !== "fixture" ||
          spec.command.length !== 1 ||
          spec.command[0] !== "fixture" ||
          spec.env?.INPUT !== "fixture-protected-value"
        )
          return Stream.die("Unexpected fixture target");
        return Stream.make(
          { kind: "stderr" as const, chunk: new TextEncoder().encode(spec.env.INPUT) },
          { exitCode: 7 },
        ).pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              if ("exitCode" in chunk) counts.exits++;
            }),
          ),
        );
      },
    }),
  );
  const registry = Object.freeze(
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([applied.provider]),
      appliedState: (path) =>
        Effect.gen(function* () {
          if (pending) {
            pending = false;
            yield* Deferred.succeed(pause, undefined);
            yield* Deferred.await(resume);
          }
          return path === root ? { kind: "applied" as const, plan: applied } : { kind: "absent" as const };
        }),
      appliedPlansFor: (path) => Effect.succeed(path === root ? [applied] : []),
      readAppliedPlanStrict: (target) =>
        Effect.succeed(
          target.id === applied.id && target.provider === applied.provider ? applied : undefined,
        ),
      select: () => Effect.succeed(provider),
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(RuntimeProvider, provider),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(AppPlanner, { plan: unexpected }),
  );
  return {
    provider,
    registry,
    applied,
    layer,
    counts,
    pause,
    resume,
    pauseNext: () => {
      pending = true;
    },
  };
};
