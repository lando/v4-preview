import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appMutationLockKey } from "@lando/engine/operations/app-mutation-lock";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { globalDestroy } from "../../src/operations/global-destroy.ts";
import { globalStop } from "../../src/operations/global-stop.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { ownedGlobalOrphan } from "./owned-global-orphan.ts";

const withDataRoot = async (use: (dataRoot: string) => Promise<void>) => {
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-global-observation-")));
  try {
    await use(dataRoot);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
};

test("selected global stop removes a pre-upgrade container while its legacy plan is still applied", async () => {
  await withDataRoot(async (dataRoot) => {
    const root = AbsolutePath.make(join(dataRoot, "global"));
    const legacy = ownedGlobalOrphan(root, dataRoot);
    const { "dev.lando.data-root": _owner, ...labels } = legacy.labels ?? {};
    const harness = await globalTeardownHarness(dataRoot, {
      plan: globalPlanAt(root),
      services: [{ ...legacy, labels }],
    });
    const result = await Effect.runPromise(
      globalStop({ services: ["ssh-agent"] }).pipe(Effect.provide(harness.layer)),
    );
    expect(result.servicesStopped).toEqual(["ssh-agent"]);
  });
});

test.each(["stop", "destroy"] as const)("global %s handles an idle applied owner", async (command) => {
  await withDataRoot(async (dataRoot) => {
    const root = AbsolutePath.make(join(dataRoot, "global"));
    await mkdir(root);
    let calls: ReadonlyArray<string> = [];
    let statusReads = 0;
    const marker = podmanStorage("unix:///managed/podman.sock").identity;
    const harness = await globalTeardownHarness(dataRoot, {
      plan: { ...globalPlanAt(root), engineIdentity: marker },
      status: Effect.sync(() => {
        statusReads++;
        return {
          state:
            calls.includes("ensureReady") || (command === "stop" && statusReads > 1)
              ? ("running" as const)
              : ("idle" as const),
        };
      }),
    });
    calls = harness.calls;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const withManagedProvider = Effect.provideService(RuntimeProviderRegistry, {
          ...registry,
          select: (target) =>
            registry.select(target).pipe(
              Effect.map((provider) => ({
                ...provider,
                readEngineIdentity: Effect.sync(() => (calls.includes("ensureReady") ? marker : undefined)),
              })),
            ),
        });
        return yield* command === "stop"
          ? globalStop().pipe(withManagedProvider)
          : globalDestroy({}).pipe(withManagedProvider);
      }).pipe(Effect.provide(harness.layer)),
    );
    expect(result.outcome).toBe(command === "stop" ? "unchanged" : "destroyed");
    expect(calls.filter((call) => call === "ensureReady")).toHaveLength(command === "stop" ? 0 : 1);
    expect(calls.filter((call) => call === "bringDown")).toHaveLength(command === "stop" ? 0 : 1);
    if (command === "stop") {
      expect(statusReads).toBe(1);
      expect(calls).toContain("removeRoutes");
    }
  });
});

for (const command of ["stop", "destroy"] as const) {
  test(`${command} observes a stopped runtime without starting or listing it`, async () => {
    await withDataRoot(async (dataRoot) => {
      // Given an absent global root and isAvailable=true on a stopped managed runtime.
      const harness = await globalTeardownHarness(dataRoot, { status: Effect.succeed({ state: "idle" }) });
      // When teardown has no applied state.
      const result =
        command === "stop"
          ? await Effect.runPromise(globalStop().pipe(Effect.provide(harness.layer)))
          : await Effect.runPromise(globalDestroy({}).pipe(Effect.provide(harness.layer)));
      // Then only coordination storage is created; the global root and runtime remain untouched.
      expect(result.materialized).toBe(false);
      expect(harness.calls).toEqual(["removeRoutes"]);
      const globalRoot = join(dataRoot, "global");
      const lockDirectory = `.lando-global-${appMutationLockKey("global", globalRoot)}`;
      expect((await readdir(dataRoot)).toSorted()).toEqual([
        lockDirectory,
        ...(command === "destroy" ? ["cache"] : []),
      ]);
      const sentinel = Bun.file(
        join(dataRoot, lockDirectory, `${appMutationLockKey("global", globalRoot)}.lck`),
      );
      expect(await sentinel.exists()).toBe(process.platform === "win32");
      if (process.platform === "win32") expect(await sentinel.text()).toBe("");
      await expect(stat(globalRoot)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  for (const mode of ["applied", "orphans"] as const) {
    test(`${command} tears down ${mode} evidence through a symlinked user data root`, async () => {
      await withDataRoot(async (dataRoot) => {
        // Given canonical-owned resources reached through a real symlink or Windows junction.
        const root = AbsolutePath.make(join(dataRoot, "global"));
        await mkdir(root);
        await writeFile(join(root, ".lando.dist.yml"), "services:\n  broken line\n");
        const alias = join(dataRoot, "alias");
        await symlink(dataRoot, alias, process.platform === "win32" ? "junction" : "dir");
        const plan = globalPlanAt(root);
        const harness = await globalTeardownHarness(
          alias,
          mode === "applied" ? { plan } : { services: [ownedGlobalOrphan(root, dataRoot)] },
        );
        // When teardown resolves exact ownership before any desired config read.
        const result =
          command === "stop"
            ? await Effect.runPromise(globalStop().pipe(Effect.provide(harness.layer)))
            : await Effect.runPromise(globalDestroy({}).pipe(Effect.provide(harness.layer)));
        // Then evidence removal, event refs, and orphan selection all use canonical ownership.
        expect(result.materialized).toBe(true);
        expect("servicesStopped" in result ? result.servicesStopped : result.servicesDestroyed).toEqual([
          "ssh-agent",
        ]);
        expect(harness.calls).toContain(mode === "applied" ? "bringDown" : "bringDownObserved");
        if (mode === "applied") {
          const actedOn = command === "stop" ? harness.stoppedPlans : harness.destroyed;
          expect(actedOn).toEqual([plan]);
          expect(actedOn[0]?.identity).toEqual({
            appRoot: root,
            ownerKey: appIdentityKey("owner", root),
          });
        } else if (command === "stop") {
          expect(harness.stopped.map((service) => service.appRoot)).toEqual([root]);
        } else {
          expect(harness.selectedRoots.at(-1)).toBe(root);
        }
        if (command === "stop") expect(harness.destroyed).toEqual([]);
        if (command === "stop") expect(harness.removed).toEqual([]);
        if (command === "stop") expect(harness.eventRoots).toEqual([root, root]);
        expect(harness.calls).not.toContain("ensureReady");
      });
    });
  }
}

const unavailable = new ProviderUnavailableError({
  providerId: "lando",
  operation: "inspect",
  message: "runtime observation unavailable",
  remediation: "Install or start the `lando` provider and confirm it can perform `inspect`.",
});
for (const probe of ["availability", "status"] as const) {
  test(`global teardown treats ${probe} failure as unobserved runtime when nothing is recorded`, async () => {
    await withDataRoot(async (dataRoot) => {
      const harness = await globalTeardownHarness(dataRoot, { [probe]: Effect.fail(unavailable) });
      await Effect.runPromise(globalStop().pipe(Effect.provide(harness.layer)));
      expect(harness.calls).toEqual(["removeRoutes"]);
    });
  });
}

test("global teardown preserves applied-state failures even when runtime observation is unavailable", async () => {
  await withDataRoot(async (dataRoot) => {
    const harness = await globalTeardownHarness(dataRoot, {
      status: Effect.succeed({ state: "idle" }),
      appliedPlans: Effect.fail(unavailable),
    });
    const result = await Effect.runPromise(globalStop().pipe(Effect.provide(harness.layer), Effect.result));
    expect(result).toMatchObject({ _tag: "Failure", failure: unavailable });
    expect(harness.calls).toEqual([]);
  });
});

for (const detail of ["owner-key", "canonical-root"] as const) {
  test(`global teardown refuses mismatched ${detail} through a symlinked root`, async () => {
    await withDataRoot(async (dataRoot) => {
      const root = AbsolutePath.make(join(dataRoot, "global"));
      await mkdir(root);
      const alias = join(dataRoot, "alias");
      await symlink(dataRoot, alias, process.platform === "win32" ? "junction" : "dir");
      const aliasRoot = AbsolutePath.make(join(alias, "global"));
      const plan = globalPlanAt(root);
      const invalid =
        detail === "owner-key"
          ? { ...plan, identity: { appRoot: root, ownerKey: appIdentityKey("owner", aliasRoot) } }
          : { ...plan, root: aliasRoot };
      const harness = await globalTeardownHarness(alias, { plan: invalid });
      const result = await Effect.runPromise(globalStop().pipe(Effect.provide(harness.layer), Effect.result));
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppResolveError", detail } });
      expect(harness.calls).toEqual([]);
    });
  });
}
