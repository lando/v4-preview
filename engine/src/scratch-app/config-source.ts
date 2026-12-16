import { isAbsolute } from "node:path";
import { isPathWithin } from "@lando/paths";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { ScratchAppError } from "@lando/sdk/errors";
import type { ScratchSource } from "@lando/sdk/services";
import { Effect } from "effect";
import { pinScratchForkRoot } from "./fork-source.ts";

const qualifiedWorkspace: unique symbol = Symbol("qualifiedScratchConfigWorkspace");

const admittedWorkspace: unique symbol = Symbol("admittedScratchConfigWorkspace");

const qualifiedSource: unique symbol = Symbol("qualifiedScratchConfigSource");

export interface AdmittedScratchConfigSource {
  readonly [qualifiedSource]: true;
  readonly root: string;
  readonly verify: Effect.Effect<void, ScratchAppError>;
}

const sourceOutsidePolicy = () =>
  new ScratchAppError({
    operation: "acquire",
    message: "The configured scratch source is outside the permitted source roots.",
    remediation: "Choose a directory under one of the execution policy's source roots.",
  });

/** Admit a copy source only. Host mount and shared storage authority are separate. */
export const admitScratchConfigSource = Effect.fnUntraced(function* (
  sourceRoot: string,
  sourceRoots: readonly string[],
) {
  if (!isAbsolute(sourceRoot)) return yield* sourceOutsidePolicy();
  for (const root of sourceRoots) {
    if (!isAbsolute(root) || !isPathWithin(root, sourceRoot)) continue;
    const allowed = yield* pinScratchForkRoot(root);
    const source = yield* pinScratchForkRoot(sourceRoot);
    if (!isPathWithin(allowed.root, source.root)) continue;
    const verify = allowed.verify.pipe(Effect.andThen(source.verify));
    yield* verify;
    return { [qualifiedSource]: true, root: source.root, verify } satisfies AdmittedScratchConfigSource;
  }
  return yield* sourceOutsidePolicy();
});

const workspaceDenied = () =>
  new ScratchAppError({
    operation: "acquire",
    message: "The requested scratch workspace is not the authorized destination.",
    remediation: "Authorize the exact absolute destination directory before acquiring the workspace.",
  });

/** Pin the trusted destination independently of authored configuration and generic mount roots. */
export const pinScratchConfigWorkspace = Effect.fnUntraced(function* (destination: string) {
  if (!isAbsolute(destination)) return yield* workspaceDenied();
  const selected = yield* pinScratchForkRoot(destination);
  const canonical = yield* pinScratchForkRoot(selected.root);
  const verify = selected.verify.pipe(Effect.andThen(canonical.verify));
  yield* verify;
  return { [qualifiedWorkspace]: true as const, root: selected.root, verify };
});

export type ScratchConfigWorkspace = Effect.Success<ReturnType<typeof pinScratchConfigWorkspace>>;

export const admitScratchConfigWorkspace = Effect.fnUntraced(function* (
  requested: string,
  grant: ScratchConfigWorkspace | undefined,
  allowAbsoluteMounts: boolean,
) {
  if (
    grant === undefined ||
    grant[qualifiedWorkspace] !== true ||
    !allowAbsoluteMounts ||
    !isAbsolute(requested)
  )
    return yield* workspaceDenied();
  const selected = yield* pinScratchForkRoot(requested);
  if (selected.root !== grant.root) return yield* workspaceDenied();
  const verify = selected.verify.pipe(Effect.andThen(grant.verify));
  yield* verify;
  return { [admittedWorkspace]: true as const, root: grant.root, verify };
});

/** The digest is provenance to display and persist, not a grant or a way to reload the source. */
export const summarizeScratchConfigSource = (
  admitted: AdmittedScratchConfigSource,
  validatedWire: unknown,
): Extract<ScratchSource, { kind: "config" }> => ({
  kind: "config",
  sourceRootIdentity: `sha256:${sha256Hex(admitted.root)}`,
  configDigest: `sha256:${sha256Hex(canonicalJson(validatedWire))}`,
});
