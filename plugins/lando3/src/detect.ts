import type { ConfigTranslateDetectInput, ConfigTranslateMatch } from "@lando/sdk/schema";
import { Effect } from "effect";
import { LANDO3_TRANSLATOR_ID } from "./contract.ts";
import { convertibleFiles, readAppFiles } from "./file-dialects.ts";
import type { Lando3Signal } from "./signals.ts";

// These four top-level keys can survive hand migration, so alone they are only
// likely. Every other signal is a legacy structural spelling or recipe-layer
// filename and is exact; neither catalog versions nor a missing runtime qualify.
const WEAK_SIGNALS: ReadonlySet<Lando3Signal> = new Set(["compose", "plugin-dirs", "plugins", "excludes"]);

/** The files a conversion of the whole app replaces. Nothing but a guess says so when none has a signal. */
export const detectLando3 = (
  input: ConfigTranslateDetectInput,
): Effect.Effect<ReadonlyArray<ConfigTranslateMatch>, never> =>
  Effect.map(readAppFiles(input.documents), (files) => {
    const matched = convertibleFiles(files);
    if (matched.length === 0) return [];
    const signals = [...new Set(matched.flatMap((file) => file.signals))];
    return [
      {
        translator: LANDO3_TRANSLATOR_ID,
        sourceIds: matched.map(({ document }) => document.sourceId),
        confidence:
          signals.length === 0
            ? "possible"
            : signals.some((signal) => !WEAK_SIGNALS.has(signal))
              ? "exact"
              : "likely",
        summary:
          signals.length === 0
            ? "Lando 3 can read these files, but nothing in them is only Lando 3."
            : `Lando 3 signals: ${signals.join(", ")}.`,
      },
    ];
  });
