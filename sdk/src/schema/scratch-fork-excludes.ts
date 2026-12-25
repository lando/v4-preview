import { Schema } from "effect";

// ==== Scratch fork exclusion patterns
const encoder = new TextEncoder();
// The optional leading anchor and trailing directory marker are not a match key.
const emptyMatchKey = /^(?:\.?\/\/?)$/u;

export const ScratchForkPattern = Schema.String.check(
  Schema.makeFilter(
    (pattern) => {
      if (pattern.startsWith("!")) return "Negation is not supported in scratch fork patterns.";
      if (pattern.length > 512 || encoder.encode(pattern).length > 512)
        return "Expected a pattern of at most 512 UTF-8 bytes.";
      if (pattern.trim() === "" || emptyMatchKey.test(pattern) || /\p{Cc}/u.test(pattern))
        return "Expected a nonblank pattern with a match key and no control characters.";
      return true;
    },
    { "~structural": true, toJsonSchema: () => ({ maxLength: 512 }) },
  ),
)
  .pipe(Schema.brand("ScratchForkPattern"))
  .annotate({
    description:
      "A nonblank full scratch fork exclusion pattern of at most 512 UTF-8 bytes, with a match key, no control characters and no leading !.",
  });
export type ScratchForkPattern = typeof ScratchForkPattern.Type;

export const ScratchForkExcludes = Schema.Array(ScratchForkPattern)
  .check(Schema.isMaxLength(128, { "~structural": true }))
  .annotate({ description: "Up to 128 additional patterns excluded from a full scratch fork." });
export type ScratchForkExcludes = typeof ScratchForkExcludes.Type;
