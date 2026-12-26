import type { ColorMode, LogLevel, RENDERER_MODES } from "@lando/sdk/schema";
import type { LandoFlagSpelling } from "../lando-flags";
import type { CompletionCandidate } from "./protocol";

type RendererMode = (typeof RENDERER_MODES)[number];

// The SDK's own lists load Effect with the rest of its schema, so each mirror here is a record the
// compiler holds to the SDK's type: a mode added there fails to typecheck until it is added here.
const RENDERERS: Readonly<Record<RendererMode, string>> = {
  lando: "Interactive task display.",
  json: "Structured events and a JSON result.",
  plain: "One line per event.",
  verbose: "Every event, one line each.",
};
const COLORS: Readonly<Record<ColorMode, string>> = {
  auto: "Follow the terminal.",
  always: "Color pipes too.",
  never: "No color.",
};
const LOG_LEVELS: Readonly<Record<LogLevel, true>> = {
  none: true,
  error: true,
  warn: true,
  info: true,
  debug: true,
  trace: true,
};

const described = (values: Readonly<Record<string, string>>): readonly CompletionCandidate[] =>
  Object.entries(values).map(([value, description]) => ({ value, description }));

export const plainCandidates = (values: readonly string[]): readonly CompletionCandidate[] =>
  values.map((value) => ({ value }));

/** The fixed values one of Lando's own flags takes, or none for a flag whose value is free text. */
export const landoFlagValues = (
  spelling: LandoFlagSpelling,
  formats: readonly string[],
): readonly CompletionCandidate[] => {
  switch (spelling) {
    case "--format":
      return plainCandidates(formats);
    case "--renderer":
      return described(RENDERERS);
    case "--color":
      return described(COLORS);
    case "--log-level":
      return plainCandidates(Object.keys(LOG_LEVELS));
    default:
      return [];
  }
};
