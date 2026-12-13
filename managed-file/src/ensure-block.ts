import type { ManagedFileError } from "@lando/sdk/errors";
import type { ManagedFile } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { ManagedFileOperation } from "./codecs.ts";
import {
  appendBlock,
  commentPrefix,
  composeBlock,
  containsBlockFence,
  locateBlockSpan,
  normalizeBlockText,
  parseBlockMeta,
  spliceBlock,
} from "./marker.ts";
import {
  type DecideContext,
  type Decision,
  type ManagedFileBackend,
  failManaged,
  renderBody,
} from "./service-types.ts";

const readSeed = (
  backend: ManagedFileBackend,
  base: string,
  seed: string | undefined,
  operation: ManagedFileOperation,
): Effect.Effect<string | undefined, ManagedFileError> =>
  seed === undefined
    ? Effect.succeed(undefined)
    : backend.resolveTarget(base, seed, operation).pipe(
        Effect.flatMap((seedAbs) => backend.readRawMaybe(seedAbs, operation)),
        Effect.map((content) => (content === null || content === "" ? undefined : content)),
      );

const malformedFenceDecision = (ctx: DecideContext): Decision => ({
  action: "conflict",
  relPath: ctx.mf.path,
  abs: ctx.abs,
  base: ctx.base,
  failConflict: true,
  failRemediation: `The Lando block markers in ${ctx.mf.path} are incomplete or duplicated. Delete the marker lines and any leftover lines of the old block, then run the command again; Lando appends a fresh block.`,
});

/** Pure byte-preserving decision engine for opt-in `ensureBlock` (e.g. `.env`). */
export const decideEnsuredBlock = (
  ctx: DecideContext,
  ensureBlock: NonNullable<ManagedFile["ensureBlock"]>,
): Effect.Effect<Decision, ManagedFileError> => {
  const prefix = commentPrefix(ctx.mf.format);
  if (prefix === null) {
    return failManaged("format", ctx.operation, {
      path: ctx.mf.path,
      remediation: "`block` mode needs a comment-capable format; use `file` mode for JSON.",
    });
  }
  const skipped: Decision = { action: "skip-unchanged", relPath: ctx.mf.path, abs: ctx.abs, base: ctx.base };
  if (ensureBlock.retire === true) {
    if (ctx.disk === null) return Effect.succeed(skipped);
    const span = locateBlockSpan(prefix, ctx.marker, ctx.disk);
    if (span.kind === "malformed") return Effect.succeed(malformedFenceDecision(ctx));
    if (span.kind === "absent") return Effect.succeed(skipped);
    const { meta } = parseBlockMeta(span.text);
    if (meta?.owner !== undefined && meta.owner !== ctx.mf.owner) {
      return failManaged("conflict", ctx.operation, {
        path: ctx.mf.path,
        remediation: `Managed block "${ctx.marker}" in "${ctx.mf.path}" is owned by "${meta.owner}", not "${ctx.mf.owner}".`,
      });
    }
    const before = ctx.disk.slice(0, span.start);
    const kept = before.endsWith("\n\n") ? before.slice(0, -1) : before;
    const write = `${kept}${ctx.disk.slice(span.end)}`;
    return Effect.succeed(
      write === ctx.disk
        ? skipped
        : {
            action: "update",
            relPath: ctx.mf.path,
            abs: ctx.abs,
            base: ctx.base,
            write,
            ensure: { observed: ctx.disk },
          },
    );
  }
  const notice = ensureBlock.notice;
  if (notice !== undefined && /[\r\n]/u.test(notice)) {
    return failManaged("format", ctx.operation, {
      path: ctx.mf.path,
      remediation: "The block notice must be one comment line without a line break.",
    });
  }
  return renderBody(ctx.mf, ctx.operation).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (body: string): Effect.fn.Return<Decision, ManagedFileError> {
        const blockBody = notice === undefined ? body : `${prefix} ${notice}\n${body}`;
        const desiredBlock = composeBlock(prefix, ctx.marker, blockBody);
        if (ctx.disk === null) {
          const seed = yield* readSeed(ctx.backend, ctx.base, ensureBlock.seed, ctx.operation);
          if (seed !== undefined && containsBlockFence(prefix, ctx.marker, seed)) {
            const seedPath = ensureBlock.seed ?? ctx.mf.path;
            return yield* failManaged("conflict", ctx.operation, {
              path: seedPath,
              remediation: `The seed file ${seedPath} contains a Lando block fence. Remove the lando:${ctx.marker} marker lines from ${seedPath}, then run the command again.`,
            });
          }
          return {
            action: "create",
            relPath: ctx.mf.path,
            abs: ctx.abs,
            base: ctx.base,
            write: appendBlock(seed ?? "", desiredBlock),
            ensure: { observed: null },
            ...(seed === undefined ? {} : { seedApplied: true }),
          };
        }
        const span = locateBlockSpan(prefix, ctx.marker, ctx.disk);
        if (span.kind === "malformed") return malformedFenceDecision(ctx);
        if (span.kind === "absent") {
          return {
            action: "update",
            relPath: ctx.mf.path,
            abs: ctx.abs,
            base: ctx.base,
            write: appendBlock(ctx.disk, desiredBlock),
            ensure: { observed: ctx.disk },
          };
        }
        const { meta } = parseBlockMeta(span.text);
        if (meta?.owner !== undefined && meta.owner !== ctx.mf.owner) {
          return yield* failManaged("conflict", ctx.operation, {
            path: ctx.mf.path,
            remediation: `Managed block "${ctx.marker}" in "${ctx.mf.path}" is owned by "${meta.owner}", not "${ctx.mf.owner}".`,
          });
        }
        if (normalizeBlockText(span.text) === normalizeBlockText(desiredBlock)) return skipped;
        return {
          action: "update",
          relPath: ctx.mf.path,
          abs: ctx.abs,
          base: ctx.base,
          write: spliceBlock(ctx.disk, span, desiredBlock),
          ensure: { observed: ctx.disk },
        };
      }),
    ),
  );
};
