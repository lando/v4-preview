import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { isPathWithin } from "@lando/paths";

import { LandofileIncludeError } from "@lando/sdk/errors";
import { displaySource } from "@lando/source-acquisition";
import { isMountedCandidate } from "./candidate-root.ts";
import type { AuthoredOrigin } from "./provenance.ts";

export const INCLUDE_REMEDIATION =
  "Check the includes: entry and retry after the referenced Landofile fragment is available.";

/**
 * Include messages interpolate authored sources, fragment keys, and namespaces,
 * and reach the plain terminal renderer unchanged. A repo-authored control byte
 * could otherwise rewrite or spoof terminal output, so strip them once here
 * rather than at every interpolation site.
 */
const withoutControlBytes = (value: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control bytes is the point
  value.replace(/[\u0000-\u001f\u007f]/gu, "");

export const includeError = (input: {
  readonly message: string;
  readonly source: string;
  readonly kind: LandofileIncludeError["kind"];
  readonly remediation?: string;
  readonly path?: LandofileIncludeError["path"];
}): LandofileIncludeError =>
  new LandofileIncludeError({
    message: displaySource(withoutControlBytes(input.message)),
    source: displaySource(withoutControlBytes(input.source)),
    kind: input.kind,
    remediation: displaySource(withoutControlBytes(input.remediation ?? INCLUDE_REMEDIATION)),
    path: input.path,
  });

export const attributeIncludeError = <E>(
  error: E,
  provenance?: Partial<AuthoredOrigin>,
): E | LandofileIncludeError =>
  error instanceof LandofileIncludeError
    ? new LandofileIncludeError({
        message: error.message,
        source: error.source,
        kind: error.kind,
        remediation: error.remediation,
        path: error.path ?? provenance?.path,
        file: error.file ?? provenance?.file,
        layer: error.layer ?? provenance?.layer,
      })
    : error;

/** A conversion must not leave a live include pointing at a removed source. */
export const assertRetainedInclude = (
  filePath: string,
  source: string,
  removedPaths: ReadonlySet<string>,
): void => {
  if (!removedPaths.has(filePath)) return;
  const target = basename(filePath);
  throw includeError({
    message: `Conversion would remove ${target}, which is still included${source === target ? "" : ` as ${source}`}.`,
    source,
    kind: "fetch-failed",
    remediation: "Remove the include or point it at a file that will remain after conversion.",
  });
};

// A mounted candidate holds no links and exists only in memory, so its paths are already real.
export const realpathOrSelf = (path: string): Promise<string> =>
  isMountedCandidate(path) ? Promise.resolve(path) : realpath(path).catch(() => path);

export const assertUnderRoot = async (
  root: string,
  path: string,
  source: string,
  rootLabel = "app root",
): Promise<string> => {
  const rootReal = await realpathOrSelf(root);
  // Below a candidate root, a path outside the candidate is compared as written, never resolved on the host.
  const pathReal = isMountedCandidate(root) && !isMountedCandidate(path) ? path : await realpathOrSelf(path);
  if (!isPathWithin(rootReal, pathReal)) {
    throw includeError({
      message: `Include ${source} resolves outside the ${rootLabel}.`,
      source,
      kind: "outside-root",
      remediation: `Use an include path that stays inside the ${rootLabel}.`,
    });
  }
  return pathReal;
};
