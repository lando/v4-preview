import {
  authoredPublicCredentialValues,
  authoredSourceDocument,
  committedSensitiveLiterals,
  sensitiveLandofileOccurrences,
} from "@lando/landofile/authored-literal";
import { type LandofileProvenance, provenanceOf } from "@lando/landofile/provenance";
import { RedactionService } from "@lando/redaction/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { LoadScopedLandofile } from "@lando/sdk/schema";
import { isPublicDefaultCredential, isUsableExactRedactionValue, isWholeReference } from "@lando/sdk/secrets";
import { Effect, Option } from "effect";
import {
  type EventCommandRedactionOptions,
  sensitiveEventCommandTokensForDocuments,
} from "./event-command-redaction.ts";

export type LandofileRedactionValues = {
  readonly substring: readonly string[];
  readonly wholeToken: readonly string[];
  readonly publicValues: ReadonlySet<string>;
};

const finalizeTiers = (
  substring: Set<string>,
  wholeToken: Set<string>,
  publicValues: ReadonlySet<string>,
): LandofileRedactionValues => ({
  substring: [...substring],
  wholeToken: [...wholeToken].filter((value) => !substring.has(value)),
  publicValues,
});

export const collectAuthoredRedactionTokens = (
  document: unknown,
  provenance: LandofileProvenance | undefined,
): LandofileRedactionValues => {
  const publicValues = authoredPublicCredentialValues(document);
  const committed = isPlainRecord(document)
    ? committedSensitiveLiterals(document, provenance)
    : new Set<string>();
  const substring = new Set<string>();
  const wholeToken = new Set<string>();
  for (const { value } of sensitiveLandofileOccurrences(document)) {
    if (
      isPublicDefaultCredential(value) ||
      publicValues.has(value) ||
      isWholeReference(value) ||
      !isUsableExactRedactionValue(value)
    )
      continue;
    if (committed.has(value)) wholeToken.add(value);
    else substring.add(value);
  }
  return finalizeTiers(substring, wholeToken, publicValues);
};

export const mergeLandofileRedactionValues = (
  ...parts: readonly LandofileRedactionValues[]
): LandofileRedactionValues => {
  const substring = new Set<string>();
  const wholeToken = new Set<string>();
  const publicValues = new Set<string>();
  for (const part of parts) {
    for (const value of part.substring) substring.add(value);
    for (const value of part.wholeToken) wholeToken.add(value);
    for (const value of part.publicValues) publicValues.add(value);
  }
  // These parts are authored config: disclosed bytes cover copies in other layers.
  // Explicit runtime registrations still take precedence in RedactionService.
  for (const value of wholeToken) substring.delete(value);
  return finalizeTiers(substring, wholeToken, publicValues);
};

/** Register Landofile tiers on the live service; command-result tokens stay substring-only. */
export const registerLandofileRedaction = Effect.fnUntraced(function* (values: LandofileRedactionValues) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) {
    yield* redaction.value.registerValues(values.substring);
    yield* redaction.value.registerValues(values.wholeToken, { match: "whole-token" });
  }
  return values;
});

/**
 * Add the values these documents' event and tooling steps give sensitive inputs. They mask as
 * substrings even when the same bytes are a committed literal elsewhere in the document.
 */
export const withEventCommandRedaction = Effect.fnUntraced(function* (
  values: LandofileRedactionValues,
  documents: Iterable<unknown>,
  options: EventCommandRedactionOptions = {},
): Effect.fn.Return<LandofileRedactionValues> {
  const substring = new Set([
    ...values.substring,
    ...(yield* sensitiveEventCommandTokensForDocuments(documents, options)),
  ]);
  return finalizeTiers(substring, new Set(values.wholeToken), values.publicValues);
});

export const registerResolvedLandofileRedaction = Effect.fnUntraced(function* (loaded: LoadScopedLandofile) {
  const provenance = provenanceOf(loaded);
  const authored = yield* Effect.forEach(provenance?.documents ?? [], (document) =>
    authoredSourceDocument(document).pipe(
      Effect.map((source) => collectAuthoredRedactionTokens(source.value, source.provenance)),
    ),
  );
  return yield* registerLandofileRedaction(
    yield* withEventCommandRedaction(
      mergeLandofileRedactionValues(collectAuthoredRedactionTokens(loaded.document, provenance), ...authored),
      [loaded.document, ...(provenance?.documents ?? []).map(({ document }) => document)],
      { appRoot: loaded.context.appRoot },
    ),
  );
});
