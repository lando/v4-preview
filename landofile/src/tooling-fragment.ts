import {
  type LandofileIncludeError,
  LandofileParseError,
  type LandofileValidationError,
} from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { LandofileLayer } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { attributeIncludeError, includeError } from "./include-guard.ts";
import { decodeIncludeAcquisition } from "./include-layer-overlays.ts";
import { type LoadFailureRecorder, loadPathBlocked } from "./load-failures.ts";
import { type AuthoredOrigin, type SourceDocument, authoredDocumentFrom } from "./provenance.ts";
import { validationErrorFromCause } from "./validation.ts";

const FRAGMENT_KEYS = new Set(["tooling", "includes"]);
const FRAGMENT_KEY_REMEDIATION =
  "A tooling fragment may only declare tooling: and includes: entries with kind: tooling; move other keys into the app's Landofile.";
const ENTRY_KIND_REMEDIATION =
  "Add kind: tooling and a namespace: to this entry, or move it to the app's Landofile; a tooling fragment can include only other tooling fragments.";

export const assertToolingFragment = (
  parsed: unknown,
  source: string,
  origin: AuthoredOrigin,
  documents: readonly SourceDocument[],
): Effect.Effect<
  Record<string, unknown>,
  LandofileIncludeError | LandofileParseError | LandofileValidationError
> => {
  const filePath = origin.file;
  if (!isPlainRecord(parsed)) {
    return Effect.fail(
      new LandofileParseError({
        message: `Tooling include ${source} did not parse to a mapping.`,
        filePath,
        line: undefined,
        column: undefined,
        remediation: `Rewrite the tooling include at ${filePath} as a YAML mapping with only tooling fragment keys.`,
      }),
    );
  }
  if (Object.hasOwn(parsed, "toolingIncludes")) {
    const { value, provenance } = authoredDocumentFrom({ toolingIncludes: parsed.toolingIncludes }, origin);
    const decoded = decodeIncludeAcquisition(value);
    if (Result.isFailure(decoded))
      return Effect.fail(
        validationErrorFromCause(filePath, value, decoded.failure, {
          provenance: { ...provenance, documents },
        }),
      );
  }
  const offending = Object.keys(parsed).find((key) => !FRAGMENT_KEYS.has(key));
  return offending === undefined
    ? Effect.succeed(parsed)
    : Effect.fail(
        includeError({
          message: `Tooling include ${source} declares unsupported top-level key "${offending}".`,
          source,
          kind: "forbidden-field",
          remediation: FRAGMENT_KEY_REMEDIATION,
        }),
      );
};

/** A tooling fragment nests only other tooling fragments; report every other entry where it is. */
export const assertNestedToolingIncludes = Effect.fnUntraced(function* (
  fragment: Record<string, unknown>,
  source: string,
  context: {
    readonly filePath: string;
    readonly recorder?: LoadFailureRecorder | undefined;
    readonly layer: LandofileLayer;
  },
) {
  if (!Array.isArray(fragment.includes)) return;
  for (const [index, entry] of fragment.includes.entries()) {
    if (isPlainRecord(entry) && entry.kind === "tooling") continue;
    const origin = { file: context.filePath, layer: context.layer, path: ["includes", index] };
    if (loadPathBlocked(context.recorder, origin)) continue;
    const kind = isPlainRecord(entry) && typeof entry.kind === "string" ? entry.kind : "landofile";
    const error = attributeIncludeError(
      includeError({
        message: `Tooling include ${source} declares a kind: "${kind}" entry at includes[${index}].`,
        source,
        kind: "forbidden-field",
        remediation: ENTRY_KIND_REMEDIATION,
      }),
      origin,
    );
    if (context.recorder === undefined) return yield* Effect.fail(error);
    context.recorder.record(error, { kind: "missing-content", source: origin });
  }
});
