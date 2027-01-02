import { rmSync } from "node:fs";
import { makeLandoPaths } from "@lando/paths";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { AbsolutePath, HostChangeId, type HostUninstallStep } from "@lando/sdk/schema";
import { PrivilegeService } from "@lando/sdk/services";
import { makeTestPrivilegeService } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { type UninstallOptions, uninstall } from "../../src/operations/uninstall.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeUninstallRoots } from "./uninstall-support.ts";

export const pluginId = "@lando/test-ca";
export const localId = "trust-browsers";
export const id = "test-ca:trust-browsers";
export const bucketSpec = {
  key: "browser-proof",
  version: 1,
  schema: Schema.String,
  lock: "advisory",
} as const;

export const fixture = (
  target: string,
  status: "owned" | "manual" | "skipped",
): HostMaintenanceContribution => {
  const step: HostUninstallStep = {
    id: localId,
    label: "browser trust",
    status,
    target,
    destructive: true,
    detail: status === "skipped" ? "No browser trust remains." : "Remove the certificate.",
    preserveOnKeepData: true,
    change: {
      id: HostChangeId.make("test-ca:remove-browser-certificate"),
      owner: pluginId,
      stage: "ca",
      summary: "Remove browser trust",
      reason: "Undo browser trust",
      consent: "separate",
      persistent: false,
      requirement: "recommended",
      steps: [
        {
          id: "remove",
          summary: "Remove the test marker",
          argv: [process.execPath, "-e", `await Bun.file(${JSON.stringify(target)}).delete()`],
          privileged: false,
          when: "always",
        },
      ],
      undo: { _tag: "none", detail: "No further undo." },
    },
  };
  return {
    id: "ca",
    uninstall: {
      undoSteps: [localId],
      plan: ({ stateStore }) =>
        Effect.gen(function* () {
          const bucket = yield* Effect.orDie(stateStore.open(bucketSpec));
          const proof = yield* Effect.orDie(bucket.get);
          return proof === target ? [step] : [];
        }),
      execute: ({ run, stateStore }) =>
        Effect.gen(function* () {
          if (run === undefined) return { outcome: "failed", error: "No user runner" } as const;
          const result = yield* Effect.orDie(run.run("remove"));
          if (result.exitCode !== 0) return { outcome: "failed", error: result.stderr } as const;
          const bucket = yield* Effect.orDie(stateStore.open(bucketSpec));
          yield* Effect.orDie(bucket.remove);
          return { outcome: "completed" } as const;
        }),
    },
  };
};

export const run = (options: UninstallOptions, ...maintainers: ReadonlyArray<HostMaintenanceContribution>) =>
  uninstall(options).pipe(
    Effect.provideService(HostMaintenanceRegistry, {
      maintainers: maintainers.map((maintainer) => ({ ...maintainer, pluginId })),
    }),
    Effect.provideService(
      PrivilegeService,
      makeTestPrivilegeService({
        open: () => Effect.die("An unprivileged undo must not open a sudo session"),
        elevate: () => Effect.die("An unprivileged undo must not elevate"),
      }),
    ),
    Effect.provide(BunProcessRunner.layer),
    Effect.provide(PrivateFileAccessService.layer),
  );

export const seed = (options: { readonly userDataRoot: string }, marker: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const privateFileAccess = yield* PrivateFileAccessService;
      const paths = makeLandoPaths(options);
      const stateStore = makeStateStore({ privateFileAccess, roots: paths.roots });
      const bucket = yield* makePluginStateStore(
        stateStore,
        AbsolutePath.make(paths.pluginStateDir(pluginId)),
        privateFileAccess,
      ).open(bucketSpec);
      yield* bucket.set(marker);
      return bucket;
    }).pipe(Effect.provide(PrivateFileAccessService.layer)),
  );

export const withUndoRoots = async (use: (roots: ReturnType<typeof makeUninstallRoots>) => Promise<void>) => {
  const roots = makeUninstallRoots();
  try {
    await use(roots);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
};
