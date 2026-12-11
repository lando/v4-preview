// In-memory `ManagedFileService` test double sharing the real decision logic
// (`makeManagedFileService`) over a Map-backed backend.

import { isAbsolute, relative, resolve, sep } from "node:path";
import { ManagedFileError } from "@lando/sdk/errors";
import type { LandoEvent } from "@lando/sdk/services";
import { ManagedFileService } from "@lando/sdk/services";
import { type Context, Effect, Layer } from "effect";

import { type ManagedFileBackend, type ManagedFileEvents, makeManagedFileService } from "./service.ts";

export interface TestManagedFileStore {
  /** The `ManagedFileService` implementation backed by memory. */
  readonly service: Context.Service.Shape<typeof ManagedFileService>;
  /** A `Layer` providing the in-memory service for runtime composition. */
  readonly layer: Layer.Layer<ManagedFileService>;
  /** The resolved base (app root) the store operates against. */
  readonly base: string;
  /** Read a tracked file by path relative to `base`, or `null` when absent. */
  readonly read: (relPath: string) => string | null;
  /** Seed a file in the in-memory working tree. */
  readonly seed: (relPath: string, content: string) => void;
  /** Redacted `ManagedFile` lifecycle events published since construction. */
  readonly events: () => ReadonlyArray<LandoEvent>;
}

/** Build an in-memory `ManagedFileService` for tests. */
export const makeTestManagedFileStore = Effect.fnUntraced(function* (
  options: { readonly base?: string; readonly redactText?: (text: string) => string } = {},
): Effect.fn.Return<TestManagedFileStore> {
  const base = options.base ?? "/lando-memfs/app";
  const files = new Map<string, string>();
  const published: Array<LandoEvent> = [];
  const eventSink: ManagedFileEvents = {
    redactText: options.redactText ?? ((text) => text),
    publish: (event) => Effect.sync(() => void published.push(event)),
  };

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
    writeAtomic: (abs, content, _operation, _mode, guard) => {
      if (guard !== undefined) {
        const resolved = contain(guard.base, guard.relPath);
        if (resolved === null) {
          return Effect.fail(
            new ManagedFileError({
              reason: "path",
              operation: "apply",
              path: guard.relPath,
              remediation: "Managed-file paths must stay inside the resolved base (app root).",
            }),
          );
        }
        if ((files.get(abs) ?? null) !== guard.observed) return Effect.succeed("stale" as const);
      }
      files.set(abs, content);
      return Effect.succeed("committed" as const);
    },
    removeFile: (abs) => Effect.sync(() => void files.delete(abs)),
  };

  const service = yield* makeManagedFileService(backend, eventSink);

  return {
    service,
    layer: Layer.succeed(ManagedFileService, service),
    base,
    read: (relPath) => {
      const abs = contain(base, relPath);
      return abs === null ? null : (files.get(abs) ?? null);
    },
    seed: (relPath, content) => {
      const abs = contain(base, relPath);
      if (abs !== null) files.set(abs, content);
    },
    events: () => published,
  } satisfies TestManagedFileStore;
});
