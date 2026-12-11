import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { GlobalAppError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { GlobalAppService, PathsService, StateStore } from "@lando/sdk/services";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";

import { withGlobalMutation } from "../../src/global-app/placement.ts";
import { appMutationLockKey, canonicalAppRoot } from "../../src/operations/app-mutation-lock.ts";

// Serialize the fixture's protocol, not Effect's Result JSON.
const childResultOutput = `console.log(JSON.stringify(Result.match(result, {
    onSuccess: (value) => ({ _tag: "Success", value }),
    onFailure: (failure) => ({ _tag: "Failure", failure }),
  })));`;

const fixture = async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "lando-global-mutation-")));
  const root = join(directory, "embedded-global");
  await mkdir(root);
  const paths = makeLandoPaths({
    userDataRoot: join(directory, "data"),
    userConfRoot: join(directory, "conf"),
  });
  const service = (appRoot: string) =>
    GlobalAppService.of({
      id: "global",
      root: Effect.succeed(AbsolutePath.make(appRoot)),
      paths: Effect.succeed({
        root: AbsolutePath.make(appRoot),
        distLandofile: AbsolutePath.make(join(appRoot, ".lando.dist.yml")),
        userLandofile: AbsolutePath.make(join(appRoot, ".lando.yml")),
      }),
      providerId: Effect.succeed(ProviderId.make("docker")),
      ensureRoot: Effect.void,
      ensureUserLandofile: Effect.die("No global materialization in lock tests."),
      ensureRunning: () => Effect.die("No provider startup in lock tests."),
      regenerateDist: () => Effect.die("No generation in lock tests."),
    });
  const base = Layer.mergeAll(
    PrivateFileAccessService.layer,
    Layer.succeed(PathsService, paths),
    Layer.succeed(GlobalAppService, service(root)),
  );
  const layer = Layer.effect(
    StateStore,
    Effect.map(PrivateFileAccessService, (access) =>
      makeStateStore({ privateFileAccess: access, roots: paths.roots }),
    ),
  ).pipe(Layer.provideMerge(base));
  const lockPath = (appRoot: string) =>
    join(
      dirname(appRoot),
      `.lando-global-${appMutationLockKey("global", appRoot)}`,
      `${appMutationLockKey("global", appRoot)}${ADVISORY_LOCK_SUFFIX}`,
    );
  return { directory, root, paths, service, layer, lockPath };
};

test("global mutations lock the actual embedded root and nested calls reuse that lock", async () => {
  const isolated = await fixture();
  try {
    const tokens = await Effect.runPromise(
      withGlobalMutation(
        Effect.gen(function* () {
          const first = yield* Effect.promise(() => Bun.file(isolated.lockPath(isolated.root)).json());
          const nested = yield* withGlobalMutation(
            Effect.promise(() => Bun.file(isolated.lockPath(isolated.root)).json()),
          );
          return { first, nested };
        }),
      ).pipe(Effect.provide(isolated.layer)),
    );
    expect(tokens.first.pid).toBe(process.pid);
    expect(tokens.nested.token).toBe(tokens.first.token);
    expect(
      (
        await Bun.file(isolated.lockPath(isolated.root))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
    expect(
      (
        await Bun.file(isolated.lockPath(isolated.paths.globalAppRoot))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("nested embedded globals with different roots refuse before acquiring another lock", async () => {
  const isolated = await fixture();
  const secondRoot = join(isolated.directory, "second-global");
  await mkdir(secondRoot);
  try {
    const result = await Effect.runPromise(
      withGlobalMutation(
        withGlobalMutation(Effect.succeed("must not enter")).pipe(
          Effect.provideService(GlobalAppService, isolated.service(secondRoot)),
          Effect.result,
        ),
      ).pipe(Effect.provide(isolated.layer)),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "GlobalAppError",
        cause: { _tag: "StateStoreError", operation: "nestedGlobalAppMutation" },
      },
    });
    expect(
      (
        await Bun.file(isolated.lockPath(secondRoot))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("cancellation releases the global lock before a later command acquires it", async () => {
  const isolated = await fixture();
  const acquired = Deferred.makeUnsafe<void>();
  try {
    const fiber = Effect.runFork(
      withGlobalMutation(Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Effect.never))).pipe(
        Effect.provide(isolated.layer),
      ),
    );
    await Effect.runPromise(Deferred.await(acquired));
    expect(await Bun.file(isolated.lockPath(isolated.root)).exists()).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(
      (
        await Bun.file(isolated.lockPath(isolated.root))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
    expect(
      await Effect.runPromise(
        withGlobalMutation(Effect.succeed("entered")).pipe(Effect.provide(isolated.layer)),
      ),
    ).toBe("entered");
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("body failures retain their identity instead of becoming coordination failures", async () => {
  const isolated = await fixture();
  const failure = new StateStoreError({
    reason: "io",
    operation: "read-policy",
    path: "/policy",
    remediation: "Repair policy permissions.",
  });
  try {
    const result = await Effect.runPromise(
      Effect.result(withGlobalMutation(Effect.fail(failure))).pipe(Effect.provide(isolated.layer)),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBe(failure);
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("coordination failures retain lock remediation rather than blaming policy booleans", async () => {
  const isolated = await fixture();
  try {
    const result = await Effect.runPromise(
      Effect.result(withGlobalMutation(Effect.void)).pipe(
        Effect.provideService(PrivateFileAccessService, {
          enforce: async () => {
            throw new Error("private lock access denied");
          },
          verify: async () => undefined,
        }),
        Effect.provide(isolated.layer),
      ),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GlobalAppError);
      expect(result.failure.operation).toBe("coordination");
      expect(result.failure.remediation).not.toContain("boolean");
    }
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("different global roots stay independent, and cross-root nesting refuses without waiting", async () => {
  const isolated = await fixture();
  const otherPaths = makeLandoPaths({
    userDataRoot: join(isolated.directory, "other-data"),
    userConfRoot: join(isolated.directory, "other-conf"),
  });
  const otherRoot = join(isolated.directory, "other-global");
  await mkdir(otherRoot);
  const otherBase = Layer.mergeAll(
    PrivateFileAccessService.layer,
    Layer.succeed(PathsService, otherPaths),
    Layer.succeed(GlobalAppService, isolated.service(otherRoot)),
  );
  const otherLayer = Layer.effect(
    StateStore,
    Effect.map(PrivateFileAccessService, (access) =>
      makeStateStore({ privateFileAccess: access, roots: otherPaths.roots }),
    ),
  ).pipe(Layer.provideMerge(otherBase));
  const entered = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  try {
    const owner = Effect.runFork(
      withGlobalMutation(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.provide(isolated.layer)),
    );
    await Effect.runPromise(Deferred.await(entered));
    try {
      expect(
        await Effect.runPromise(
          withGlobalMutation(Effect.succeed("independent")).pipe(
            Effect.provide(otherLayer),
            Effect.timeout("2 seconds"),
          ),
        ),
      ).toBe("independent");
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await Effect.runPromise(Fiber.join(owner));
    }
    const nested = await Effect.runPromise(
      withGlobalMutation(
        Effect.gen(function* () {
          expect(yield* canonicalAppRoot(isolated.root)).toBe(isolated.root);
          return yield* withGlobalMutation(Effect.succeed("must not run")).pipe(
            Effect.provide(otherLayer),
            Effect.result,
          );
        }),
      ).pipe(Effect.provide(isolated.layer), Effect.timeout("2 seconds")),
    );
    expect(nested).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "GlobalAppError",
        cause: { _tag: "StateStoreError", operation: "nestedGlobalAppMutation" },
      },
    });
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("shared runtime excludes independent peer processes across data profiles and hands off after release", async () => {
  const isolated = await fixture();
  const repo = process.cwd();
  const ready = join(isolated.directory, "owner-ready");
  const release = join(isolated.directory, "release-owner");
  const peerRoot = isolated.root;
  const peerConf = join(isolated.directory, "peer-conf");
  const script = join(isolated.directory, "peer.ts");
  await Bun.write(
    script,
    `
      import {Effect,Layer,Result} from "${repo}/node_modules/effect/dist/index.js";
      import {makeLandoPaths} from "${repo}/paths/src/paths.ts";
      import {GlobalAppService,PathsService,StateStore} from "${repo}/sdk/src/services/index.ts";
      import {PrivateFileAccessService} from "${repo}/state-store/src/private-file-access.ts";
      import {makeStateStore} from "${repo}/state-store/src/service.ts";
      import {withGlobalMutation} from "${repo}/engine/src/global-app/placement.ts";
      const owner=process.argv[2]==="owner";
      const root=owner?${JSON.stringify(isolated.root)}:${JSON.stringify(peerRoot)};
      const paths=makeLandoPaths({userDataRoot:owner?${JSON.stringify(isolated.paths.roots.userDataRoot)}:${JSON.stringify(join(isolated.directory, "peer-data"))},userConfRoot:owner?${JSON.stringify(isolated.paths.roots.userConfRoot)}:${JSON.stringify(peerConf)}});
      const base=Layer.mergeAll(PrivateFileAccessService.layer,Layer.succeed(PathsService,paths),Layer.succeed(GlobalAppService,{id:"global",paths:Effect.succeed({root})}));
      const layer=Layer.effect(StateStore,Effect.map(PrivateFileAccessService,access=>makeStateStore({privateFileAccess:access,roots:paths.roots}))).pipe(Layer.provideMerge(base));
      const result=await Effect.runPromise(withGlobalMutation(Effect.promise(async()=>{
        if(owner){await Bun.write(${JSON.stringify(ready)},"ready");while(!await Bun.file(${JSON.stringify(release)}).exists())await Bun.sleep(5)}
        return "owned";
      })).pipe(Effect.result,Effect.provide(layer)));
      ${childResultOutput}
    `,
  );
  const spawn = (mode: string) =>
    Bun.spawn([process.execPath, script, mode], {
      env: { ...process.env, LANDO_LOCK_TIMEOUT_MS: "180" },
      stdout: "pipe",
      stderr: "pipe",
    });
  const resultOf = async (child: ReturnType<typeof spawn>) => {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(err).toBe("");
    return JSON.parse(out);
  };
  const owner = spawn("owner");
  const deadline = setTimeout(() => owner.kill(), 10000);
  try {
    for (let attempt = 0; attempt < 1000 && !(await Bun.file(ready).exists()); attempt++) await Bun.sleep(5);
    expect(await Bun.file(ready).exists()).toBe(true);
    const peer = await resultOf(spawn("peer"));
    expect(peer).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "GlobalAppError", cause: { _tag: "AppLockTimeoutError" } },
    });
    await Bun.write(release, "release");
    expect(await resultOf(owner)).toMatchObject({ _tag: "Success", value: "owned" });
    expect(await resultOf(spawn("peer"))).toMatchObject({ _tag: "Success", value: "owned" });
  } finally {
    await Bun.write(release, "release");
    await owner.exited;
    clearTimeout(deadline);
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("global coordination preserves merged body errors and their secondary roles", async () => {
  const isolated = await fixture();
  const primary = new StateStoreError({
    reason: "io",
    operation: "primary",
    path: "/primary",
    remediation: "Repair primary.",
  });
  const secondary = new StateStoreError({
    reason: "io",
    operation: "secondary",
    path: "/secondary",
    remediation: "Repair secondary.",
  });
  try {
    const outcome = await Effect.runPromiseExit(
      withGlobalMutation(
        Effect.failCause(mergeFailure(Cause.fail(primary), Cause.fail(secondary), "rollback")),
      ).pipe(Effect.provide(isolated.layer)),
    );
    expect(Exit.isFailure(outcome)).toBe(true);
    if (Exit.isFailure(outcome)) {
      const failure = failureOutcomeFromCause(outcome.cause);
      expect(failure.error).toBe(primary);
      expect(failure.additionalErrors).toEqual([{ role: "rollback", error: secondary }]);
    }
    expect(
      await Effect.runPromise(
        withGlobalMutation(Effect.succeed("released")).pipe(Effect.provide(isolated.layer)),
      ),
    ).toBe("released");
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("global coordination preserves body defect identity and releases both leases", async () => {
  const isolated = await fixture();
  const defect = new Error("body defect");
  try {
    const outcome = await Effect.runPromiseExit(
      withGlobalMutation(Effect.die(defect)).pipe(Effect.provide(isolated.layer)),
    );
    expect(Exit.isFailure(outcome)).toBe(true);
    if (Exit.isFailure(outcome)) {
      const defects = outcome.cause.reasons.filter(Cause.isDieReason);
      expect(defects).toHaveLength(1);
      expect(defects[0]?.defect).toBe(defect);
    }
    expect(
      (
        await Bun.file(isolated.lockPath(isolated.root))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
    expect(
      await Effect.runPromise(
        withGlobalMutation(Effect.succeed("released")).pipe(Effect.provide(isolated.layer)),
      ),
    ).toBe("released");
  } finally {
    await rm(isolated.directory, { recursive: true, force: true });
  }
});

test("interruption retains the global lease until an admitted uncancelable operation settles", async () => {
  const isolated = await fixture();
  const admitted = Deferred.makeUnsafe<void>();
  let settle: () => void = () => undefined;
  const pendingOperation = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let completed = false;
  let joined = false;
  const owner = Effect.runFork(
    withGlobalMutation(
      Deferred.succeed(admitted, undefined).pipe(
        Effect.andThen(Effect.promise(() => pendingOperation)),
        Effect.tap(() =>
          Effect.sync(() => {
            completed = true;
          }),
        ),
        Effect.uninterruptible,
      ),
    ).pipe(Effect.provide(isolated.layer)),
  );
  try {
    await Effect.runPromise(Deferred.await(admitted));
    const interrupted = Effect.runFork(
      Fiber.interrupt(owner).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            joined = true;
          }),
        ),
      ),
    );
    await Effect.runPromise(Effect.yieldNow);
    expect(joined).toBe(false);
    expect(completed).toBe(false);
    expect(await Bun.file(isolated.lockPath(isolated.root)).exists()).toBe(true);
    settle();
    await Effect.runPromise(Fiber.join(interrupted));
    const exit = await Effect.runPromise(Fiber.await(owner));
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(completed).toBe(true);
    expect(joined).toBe(true);
    expect(
      (
        await Bun.file(isolated.lockPath(isolated.root))
          .text()
          .catch(() => "")
      ).trim(),
    ).toBe("");
  } finally {
    settle();
    await Effect.runPromise(Fiber.interrupt(owner));
    await rm(isolated.directory, { recursive: true, force: true });
  }
});
