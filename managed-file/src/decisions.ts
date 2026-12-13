import { sha256Hex } from "@lando/sdk/digest";
import type { ManagedFileError } from "@lando/sdk/errors";
import type { ManagedFile } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { ManagedFileOperation } from "./codecs.ts";
import { decideEnsuredBlock } from "./ensure-block.ts";
import {
  commentPrefix,
  composeBlock,
  composeFileContent,
  findBlock,
  insertBlock,
  normalizeBlockText,
  parseBlockMeta,
  parseFileMarker,
  replaceBlock,
} from "./marker.ts";
import {
  type DecideContext,
  type Decision,
  type ManagedFileBackend,
  failManaged,
  renderBody,
} from "./service-types.ts";

export {
  type CommitGuard,
  type DecideContext,
  type Decision,
  type ManagedFileBackend,
  failManaged,
  parsePerms,
  remediationForReason,
  renderBody,
} from "./service-types.ts";

const conflictDecision = (ctx: DecideContext, desired: string, disk: string): Decision => {
  const mode = ctx.force || ctx.mf.onConflict === "overwrite" ? "overwrite" : (ctx.mf.onConflict ?? "skip");
  if (mode === "overwrite") {
    return {
      action: "update",
      relPath: ctx.mf.path,
      abs: ctx.abs,
      base: ctx.base,
      write: desired,
      backupContent: disk,
      conflict: true,
    };
  }
  return {
    action: "conflict",
    relPath: ctx.mf.path,
    abs: ctx.abs,
    base: ctx.base,
    conflict: true,
    failConflict: mode === "fail",
  };
};

const decideFileMode = (ctx: DecideContext): Effect.Effect<Decision, ManagedFileError> =>
  renderBody(ctx.mf, ctx.operation).pipe(
    Effect.flatMap((body) => {
      const desired = composeFileContent(ctx.mf.format, ctx.marker, body, {
        owner: ctx.mf.owner,
        includeDigest: true,
      });
      if (ctx.disk === null) {
        return Effect.succeed<Decision>({
          action: "create",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
          write: desired,
          createOnly: true,
        });
      }
      const parsed = parseFileMarker(ctx.mf.format, ctx.disk);
      if (parsed.kind === "none") {
        return Effect.succeed<Decision>({
          action: "skip-adopted",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      if (parsed.owner !== undefined && parsed.owner !== ctx.mf.owner) {
        return failManaged("conflict", ctx.operation, {
          path: ctx.mf.path,
          remediation: `Managed file "${ctx.mf.path}" is owned by "${parsed.owner}", not "${ctx.mf.owner}".`,
        });
      }
      if (parsed.marker !== ctx.marker) {
        return Effect.succeed<Decision>({
          action: "skip-adopted",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      if (normalizeBlockText(ctx.disk) === normalizeBlockText(desired)) {
        return Effect.succeed<Decision>({
          action: "skip-unchanged",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      const currentBodyDigest = sha256Hex(normalizeBlockText(parsed.bodyWithoutMarker));
      const desiredParsed = parseFileMarker(ctx.mf.format, desired);
      const desiredBodyDigest =
        desiredParsed.kind === "found"
          ? sha256Hex(normalizeBlockText(desiredParsed.bodyWithoutMarker))
          : sha256Hex(normalizeBlockText(body));
      if (currentBodyDigest === desiredBodyDigest) {
        return Effect.succeed<Decision>({
          action: "skip-unchanged",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      if (parsed.sha256 === undefined || currentBodyDigest === parsed.sha256) {
        return Effect.succeed<Decision>({
          action: "update",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
          write: desired,
        });
      }
      return Effect.succeed(conflictDecision(ctx, desired, ctx.disk));
    }),
  );

const decideBlockMode = (ctx: DecideContext): Effect.Effect<Decision, ManagedFileError> => {
  const prefix = commentPrefix(ctx.mf.format);
  if (prefix === null) {
    return failManaged("format", ctx.operation, {
      path: ctx.mf.path,
      remediation: "`block` mode needs a comment-capable format; use `file` mode for JSON.",
    });
  }
  return renderBody(ctx.mf, ctx.operation).pipe(
    Effect.flatMap((body) => {
      const desiredBlock = composeBlock(prefix, ctx.marker, body, {
        owner: ctx.mf.owner,
        includeDigest: true,
      });
      if (ctx.disk === null) {
        return Effect.succeed<Decision>({
          action: "create",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
          write: insertBlock(null, desiredBlock),
          createOnly: true,
        });
      }
      const loc = findBlock(prefix, ctx.marker, ctx.disk);
      if (!loc.found) {
        return Effect.succeed<Decision>({
          action: "skip-adopted",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      const { meta, innerBody } = parseBlockMeta(loc.slice);
      if (meta?.owner !== undefined && meta.owner !== ctx.mf.owner) {
        return failManaged("conflict", ctx.operation, {
          path: ctx.mf.path,
          remediation: `Managed block "${ctx.marker}" in "${ctx.mf.path}" is owned by "${meta.owner}", not "${ctx.mf.owner}".`,
        });
      }
      if (normalizeBlockText(loc.slice) === normalizeBlockText(desiredBlock)) {
        return Effect.succeed<Decision>({
          action: "skip-unchanged",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
        });
      }
      const actualInnerDigest = sha256Hex(normalizeBlockText(innerBody));
      if (meta?.sha256 === undefined || actualInnerDigest === meta.sha256) {
        return Effect.succeed<Decision>({
          action: "update",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
          write: replaceBlock(loc, desiredBlock),
        });
      }
      return Effect.succeed(conflictDecision(ctx, replaceBlock(loc, desiredBlock), ctx.disk));
    }),
  );
};

export interface DecideOneInput {
  readonly backend: ManagedFileBackend;
  readonly mf: ManagedFile;
  readonly operation: ManagedFileOperation;
  readonly force: boolean;
  readonly defaultBase?: string;
  readonly pendingDisk?: ReadonlyMap<string, string | null>;
}

export const decideOne = Effect.fnUntraced(function* (
  input: DecideOneInput,
): Effect.fn.Return<Decision, ManagedFileError> {
  const { backend, mf, operation, force, defaultBase, pendingDisk } = input;
  if (mf.ensureBlock !== undefined && mf.mode !== "block") {
    return yield* failManaged("format", operation, {
      path: mf.path,
      remediation: "`ensureBlock` is only supported for `block`-mode managed files.",
    });
  }
  const base = yield* backend.resolveBase(mf.base ?? defaultBase, operation);
  const abs = yield* backend.resolveTarget(base, mf.path, operation);
  const marker = mf.marker ?? mf.id;
  const readDisk = () =>
    mf.ensureBlock !== undefined ? backend.readRawMaybe(abs, operation) : backend.readMaybe(abs, operation);
  const disk = pendingDisk?.has(abs) ? (pendingDisk.get(abs) ?? null) : yield* readDisk();
  const ctx: DecideContext = { backend, mf, abs, base, marker, disk, operation, force };
  if (mf.ensureBlock !== undefined) return yield* decideEnsuredBlock(ctx, mf.ensureBlock);
  switch (mf.mode) {
    case "file":
      return yield* decideFileMode(ctx);
    case "block":
      return yield* decideBlockMode(ctx);
    default: {
      const unreachable: never = mf.mode;
      return unreachable;
    }
  }
});
