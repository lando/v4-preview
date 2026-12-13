import { isAbsolute, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ManagedFileError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import type { ManagedFileService } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

import { type ManagedFileBackend, makeManagedFileService } from "../src/service.ts";

export interface TestManagedFileStore {
  readonly service: Context.Service.Shape<typeof ManagedFileService>;
  readonly read: (relPath: string) => string | null;
  readonly seed: (relPath: string, content: string) => void;
  /** How many atomic writes this store performed. */
  readonly writes: () => number;
}

export const makeTestManagedFileStore = Effect.fnUntraced(
  function* (): Effect.fn.Return<TestManagedFileStore> {
    const base = "/lando-managed-file-test/app";
    const files = new Map<string, string>();
    let writes = 0;

    const contain = (root: string, relPath: string): string | null => {
      if (isAbsolute(relPath)) return null;
      const target = resolve(root, relPath);
      const rel = relative(root, target);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      return target;
    };

    const backend: ManagedFileBackend = {
      resolveBase: (override) => Effect.succeed(override ?? base),
      resolveTarget: (root, relPath, operation) => {
        const abs = contain(root, relPath);
        return abs === null
          ? Effect.fail(
              new ManagedFileError({
                reason: "path",
                operation,
                path: relPath,
                remediation: "Managed-file paths must stay inside the resolved base (app root).",
              }),
            )
          : Effect.succeed(abs);
      },
      readMaybe: (abs) => Effect.succeed(files.get(abs) ?? null),
      readRawMaybe: (abs) => Effect.succeed(files.get(abs) ?? null),
      modeOf: () => Effect.succeed(undefined),
      writeAtomic: ({ abs, content, operation, guard }) => {
        if (guard !== undefined) {
          const resolved = contain(guard.base, guard.relPath);
          if (resolved === null)
            return Effect.fail(
              new ManagedFileError({
                reason: "path",
                operation,
                path: guard.relPath,
                remediation: "Managed-file paths must stay inside the resolved base (app root).",
              }),
            );
          if ((files.get(abs) ?? null) !== guard.observed) return Effect.succeed("stale" as const);
        }
        return Effect.sync(() => {
          writes += 1;
          files.set(abs, content);
          return "committed" as const;
        });
      },
      writeBackup: ({ base: root, relPath, content }) =>
        Effect.sync(() => {
          const backup = PortablePath.make(`${relPath}.bak.${sha256Hex(content)}`);
          const abs = resolve(root, backup);
          if (!files.has(abs)) files.set(abs, content);
          return backup;
        }),
      removeFile: ({ abs, operation, guard }) => {
        if (guard !== undefined) {
          const resolved = contain(guard.base, guard.relPath);
          if (resolved === null) {
            return Effect.fail(
              new ManagedFileError({
                reason: "path",
                operation,
                path: guard.relPath,
                remediation: "Managed-file paths must stay inside the resolved base (app root).",
              }),
            );
          }
          if ((files.get(abs) ?? null) !== guard.observed) return Effect.succeed("stale" as const);
        }
        files.delete(abs);
        return Effect.succeed("removed" as const);
      },
    };

    const service = yield* makeManagedFileService(backend);

    return {
      service,
      read: (relPath) => {
        const abs = contain(base, relPath);
        return abs === null ? null : (files.get(abs) ?? null);
      },
      seed: (relPath, content) => {
        const abs = contain(base, relPath);
        if (abs !== null) files.set(abs, content);
      },
      writes: () => writes,
    } satisfies TestManagedFileStore;
  },
);
