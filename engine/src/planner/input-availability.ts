import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Context, Effect, Schema } from "effect";

/**
 * Which paths a planning read may open. Every path, unless a caller narrows its inputs: a recipe
 * candidate lint offers only the candidate's files, so a path outside them is unavailable at the
 * read itself, never a missing file.
 */
export const PlanningInputs = Context.Reference<{
  readonly offers: (path: string) => boolean;
  /** Told about each read the gate refuses, with the entry that needed it. */
  readonly refused: (read: { readonly path: string; readonly entry: ValidationIssuePath }) => void;
  /** How to check what an unoffered read would have checked. */
  readonly remediation: string;
}>("@lando/engine/PlanningInputs", {
  defaultValue: () => ({
    offers: () => true,
    refused: () => undefined,
    remediation: "Read the file in place.",
  }),
});

/** A read the caller's inputs do not offer: what needs it is unchecked, not wrong. */
export class PlanningInputUnavailableError extends Schema.TaggedError<PlanningInputUnavailableError>()(
  "PlanningInputUnavailableError",
  {
    message: Schema.String,
    path: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
    authoredPath: Schema.String,
    resolvedPath: Schema.String,
    remediation: Schema.String,
  },
) {}

export const requireOfferedInput = Effect.fnUntraced(function* (input: {
  /** What is read, as the start of a sentence: "Env file", "Compose config file". */
  readonly what: string;
  /** Who declared it, after the path: "for service web". */
  readonly declaredBy: string;
  readonly path: ValidationIssuePath;
  readonly authoredPath: string;
  readonly resolvedPath: string;
}) {
  const offered = yield* PlanningInputs;
  if (offered.offers(input.resolvedPath)) return;
  offered.refused({ path: input.resolvedPath, entry: input.path });
  return yield* new PlanningInputUnavailableError({
    message: `${input.what} ${input.authoredPath} ${input.declaredBy} was not read: it is outside the files this check reads.`,
    path: input.path,
    authoredPath: input.authoredPath,
    resolvedPath: input.resolvedPath,
    remediation: offered.remediation,
  });
});
