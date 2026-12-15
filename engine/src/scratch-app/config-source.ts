import { isAbsolute } from "node:path";
import { isPathWithin } from "@lando/paths";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { ScratchAppError } from "@lando/sdk/errors";
import type { ScratchSource } from "@lando/sdk/services";
import { Effect } from "effect";
import { pinScratchForkRoot } from "./fork-source.ts";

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

/** The digest is provenance to display and persist, not a grant or a way to reload the source. */
export const summarizeScratchConfigSource = (
  admitted: AdmittedScratchConfigSource,
  validatedWire: unknown,
): Extract<ScratchSource, { kind: "config" }> => ({
  kind: "config",
  sourceRootIdentity: `sha256:${sha256Hex(admitted.root)}`,
  configDigest: `sha256:${sha256Hex(canonicalJson(validatedWire))}`,
});
