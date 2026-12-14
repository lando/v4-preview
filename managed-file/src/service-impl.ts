import type { ManagedFileError } from "@lando/sdk/errors";
import type {
  ManagedFile,
  ManagedFileAction,
  ManagedFilePlan,
  ManagedFileResult,
  PortablePath,
} from "@lando/sdk/schema";
import {
  type ManagedFileApplyOptions,
  type ManagedFileSelector,
  ManagedFileService,
} from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import {
  type CommitGuard,
  type Decision,
  type ManagedFileBackend,
  decideOne,
  failManaged,
  parsePerms,
} from "./decisions.ts";
import { type ManagedFileEvents, emitNoticeEvent, emitWriteEvent } from "./service-events.ts";
import { removeManagedFiles } from "./service-remove.ts";
import { ManagedFileServiceFactory } from "./service-types.ts";

export const makeManagedFileService = (
  backend: ManagedFileBackend,
  events?: ManagedFileEvents,
  options?: { readonly defaultBase?: string },
): Effect.Effect<Context.Service.Shape<typeof ManagedFileService>> =>
  Effect.sync(() => {
    const defaultBase = options?.defaultBase;

    const plan = Effect.fn("ManagedFileService.plan")(
      (files: ReadonlyArray<ManagedFile>): Effect.Effect<ManagedFilePlan, ManagedFileError> =>
        Effect.gen(function* () {
          const entries: Array<{
            readonly id: string;
            readonly path: PortablePath;
            readonly action: ManagedFileAction;
          }> = [];
          const pendingDisk = new Map<string, string | null>();
          for (const mf of files) {
            const decision = yield* decideOne({
              backend,
              mf,
              operation: "plan",
              force: false,
              ...(defaultBase === undefined ? {} : { defaultBase }),
              pendingDisk,
            });
            if (decision.write !== undefined) pendingDisk.set(decision.abs, decision.write);
            entries.push({ id: mf.id, path: mf.path, action: decision.action });
          }
          return { entries };
        }),
    );

    const commitOne = Effect.fnUntraced(function* (
      mf: ManagedFile,
      decision: Decision,
      attempt: number,
    ): Effect.fn.Return<ManagedFileResult["entries"][number], ManagedFileError> {
      if (decision.failConflict) {
        yield* emitNoticeEvent({
          events,
          tag: "managed-file-conflict-detected",
          mf,
          action: "conflict",
          detail: "conflict-failed",
        });
        return yield* failManaged("conflict", "apply", {
          path: mf.path,
          ...(decision.failRemediation === undefined ? {} : { remediation: decision.failRemediation }),
        });
      }
      if (decision.action === "conflict") {
        yield* emitNoticeEvent({
          events,
          tag: "managed-file-conflict-detected",
          mf,
          action: "conflict",
          detail: "conflict-skipped",
        });
        return { id: mf.id, path: mf.path, action: "conflict" };
      }
      if (decision.write === undefined) {
        yield* emitNoticeEvent({
          events,
          tag: "managed-file-skipped",
          mf,
          action: decision.action,
          detail: decision.action,
        });
        return { id: mf.id, path: mf.path, action: decision.action };
      }
      if (decision.conflict) {
        yield* emitNoticeEvent({
          events,
          tag: "managed-file-conflict-detected",
          mf,
          action: decision.action,
          detail: "conflict-overwrite [prior content will be backed up]",
        });
      }
      const backup =
        decision.backupContent === undefined
          ? undefined
          : yield* backend.writeBackup({
              base: decision.base,
              relPath: decision.relPath,
              content: decision.backupContent,
              operation: "apply",
            });
      const explicitMode = yield* parsePerms(mf.perms, mf.path, "apply");
      const mode =
        explicitMode ??
        (decision.ensure !== undefined && decision.ensure.observed !== null
          ? yield* backend.modeOf(decision.abs, "apply")
          : undefined);
      const byteLength = new TextEncoder().encode(decision.write).byteLength;
      yield* emitWriteEvent({
        events,
        tag: "pre-managed-file-write",
        mf,
        action: decision.action,
        byteLength,
        backedUp: backup !== undefined,
      });
      const guard: CommitGuard | undefined =
        decision.ensure !== undefined
          ? { base: decision.base, relPath: decision.relPath, observed: decision.ensure.observed }
          : decision.createOnly
            ? { base: decision.base, relPath: decision.relPath, observed: null, createOnly: true }
            : undefined;
      const outcome = yield* backend.writeAtomic({
        abs: decision.abs,
        content: decision.write,
        operation: "apply",
        ...(mode === undefined ? {} : { mode }),
        ...(guard === undefined ? {} : { guard }),
      });
      if (outcome === "stale") {
        if (decision.ensure !== undefined && attempt === 0) {
          const fresh = yield* decideOne({
            backend,
            mf,
            operation: "apply",
            force: false,
            ...(defaultBase === undefined ? {} : { defaultBase }),
          });
          return yield* commitOne(mf, fresh, 1);
        }
        return yield* failManaged("conflict", "apply", {
          path: mf.path,
          remediation: `${mf.path} changed while Lando was updating it. Re-run the command to retry against the latest bytes.`,
        });
      }
      yield* emitWriteEvent({
        events,
        tag: "post-managed-file-write",
        mf,
        action: decision.action,
        byteLength,
        backedUp: backup !== undefined,
      });
      return {
        id: mf.id,
        path: mf.path,
        action: decision.action,
        ...(backup === undefined ? {} : { backup }),
        ...(decision.seedApplied ? { seedApplied: true } : {}),
      };
    });

    const apply = Effect.fn("ManagedFileService.apply")(
      (
        files: ReadonlyArray<ManagedFile>,
        opts?: ManagedFileApplyOptions,
      ): Effect.Effect<ManagedFileResult, ManagedFileError> =>
        Effect.gen(function* () {
          const force = opts?.force === true;
          const entries: Array<ManagedFileResult["entries"][number]> = [];
          for (const mf of files) {
            const decision = yield* decideOne({
              backend,
              mf,
              operation: "apply",
              force,
              ...(defaultBase === undefined ? {} : { defaultBase }),
            });
            entries.push(yield* commitOne(mf, decision, 0));
          }
          return { entries };
        }),
    );

    const remove = (selector: ManagedFileSelector): Effect.Effect<ManagedFileResult, ManagedFileError> =>
      removeManagedFiles({
        backend,
        selector,
        ...(defaultBase === undefined ? {} : { defaultBase }),
      });

    return ManagedFileService.of({ plan, apply, remove });
  });

export const makeManagedFileServiceFactory = (
  backend: ManagedFileBackend,
  events?: ManagedFileEvents,
): Effect.Effect<Context.Service.Shape<typeof ManagedFileServiceFactory>> =>
  Effect.succeed(
    ManagedFileServiceFactory.of({
      forBase: (base) => makeManagedFileService(backend, events, { defaultBase: base }),
    }),
  );
