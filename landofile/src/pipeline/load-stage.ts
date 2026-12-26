import { LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { type LoadFailureRecorder, finishLoadStage } from "../load-failures.ts";
import { validationErrorFromCause } from "../validation.ts";
import { type DialectLoadContext, classifyLoadFailure } from "./legacy.ts";

/** Ordinary loads retain dialect precedence when load failures prevent strict decoding. */
export const finishClassifiedLoadStage = Effect.fnUntraced(function* (
  file: string,
  recorder: LoadFailureRecorder,
  roots: DialectLoadContext,
) {
  if (recorder.failures.length > 0) {
    for (const source of roots.documents) {
      const decoded = Schema.decodeUnknownResult(LandofileAuthoringFragmentNative)(source.document, {
        errors: "all",
        onExcessProperty: "error",
      });
      if (Result.isSuccess(decoded)) continue;
      yield* classifyLoadFailure(
        validationErrorFromCause(source.file, source.document, decoded.failure),
        roots,
      ).pipe(Effect.catchTag(["LandofileParseError", "LandofileValidationError"], () => Effect.void));
    }
  }
  yield* finishLoadStage(file, recorder);
});
