import { isAbsolute, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ManagedFileError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import { type LandoEvent, ManagedFileService } from "@lando/sdk/services";
import { type Context, Effect, Layer } from "effect";
import {
  type ManagedFileBackend,
  type ManagedFileEvents,
  ManagedFileServiceFactory,
  makeManagedFileService,
  makeManagedFileServiceFactory,
} from "./service.ts";

export interface TestManagedFileStore {
  readonly service: Context.Service.Shape<typeof ManagedFileService>;
  readonly factory: Context.Service.Shape<typeof ManagedFileServiceFactory>;
  readonly layer: Layer.Layer<ManagedFileService | ManagedFileServiceFactory>;
  readonly base: string;
  readonly read: (relPath: string) => string | null;
  readonly seed: (relPath: string, content: string) => void;
  readonly events: () => ReadonlyArray<LandoEvent>;
}

/** Build a ledger-free in-memory `ManagedFileService` sharing the real decision engine. */
export const makeTestManagedFileStore = Effect.fnUntraced(function* (
  options: { readonly base?: string; readonly redactText?: (text: string) => string } = {},
): Effect.fn.Return<TestManagedFileStore> {
  const base = options.base ?? "/lando-memfs/app";
  const files = new Map<string, string>();
  const published: LandoEvent[] = [];
  const eventSink: ManagedFileEvents = {
    redactText: options.redactText ?? ((text) => text),
    publish: (event) => Effect.sync(() => void published.push(event)),
  };

  const contain = (root: string, relPath: string): string | null => {
    if (relPath === "" || isAbsolute(relPath)) return null;
    const target = resolve(root, relPath);
    const rel = relative(root, target);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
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
      files.set(abs, content);
      return Effect.succeed("committed" as const);
    },
    writeBackup: ({ base: root, relPath, content }) => {
      const backupRel = `${relPath}.bak.${sha256Hex(content)}`;
      const abs = contain(root, backupRel);
      if (abs !== null && !files.has(abs)) files.set(abs, content);
      return Effect.succeed(PortablePath.make(backupRel));
    },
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

  const service = yield* makeManagedFileService(backend, eventSink);
  const factory = yield* makeManagedFileServiceFactory(backend, eventSink);

  return {
    service,
    factory,
    layer: Layer.merge(
      Layer.succeed(ManagedFileService, service),
      Layer.succeed(ManagedFileServiceFactory, factory),
    ),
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
