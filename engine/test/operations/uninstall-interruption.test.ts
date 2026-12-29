import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Fiber } from "effect";
import { uninstall } from "../../src/operations/uninstall";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support";

test("interrupting uninstall holds exclusion until the active deletion ends and does not start the next", async () => {
  const roots = makeUninstallRoots();
  mkdirSync(roots.userDataRoot);
  const retained = join(roots.userDataRoot, "keep-on-interrupt");
  writeFileSync(retained, "still here");
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        cleanupDiscoveredApps: async () => {
          entered.resolve();
          await finish.promise;
        },
      }),
    ).pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  try {
    await entered.promise;
    fiber.interruptUnsafe(fiber.id);
    await expect(
      Effect.runPromise(Effect.scoped(holdExclusiveLandoUse(roots.userDataRoot))),
    ).rejects.toMatchObject({ reason: "command-running" });
  } finally {
    finish.resolve();
    await Effect.runPromise(Fiber.await(fiber));
  }
  expect(await Bun.file(retained).text()).toBe("still here");
  await expect(
    Effect.runPromise(Effect.scoped(holdExclusiveLandoUse(roots.userDataRoot))),
  ).resolves.toBeDefined();
});
