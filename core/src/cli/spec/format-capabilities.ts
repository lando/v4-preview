import { landoFlagSummary } from "../lando-flags";
import { type AttachedFlagValue, Flags } from "./metadata";

export const RESULT_FORMATS = ["text", "json", "table", "yaml", "ndjson"] as const;
export type ResultFormat = (typeof RESULT_FORMATS)[number];
export const DEFAULT_RESULT_FORMAT: ResultFormat = "text";

/**
 * Formats every command honors: `text` is its human render, and `json` and
 * `yaml` are the boundary's own serializations of the result envelope. They
 * need no declaration and a command cannot narrow them away.
 */
export const UNIVERSAL_RESULT_FORMATS = ["text", "json", "yaml"] as const;

/**
 * Formats a command offers only when it produces them. `table` comes from a
 * command's own `render` and must be declared. `ndjson` is the frame sequence:
 * every command that streams frames offers it (the same frames `json` emits),
 * and a report command may supply its own frames instead (`meta:doctor`).
 * A command that produces neither refuses rather than quietly falling back to text.
 */
export const OPT_IN_RESULT_FORMATS = ["table", "ndjson"] as const;
export type OptInResultFormat = (typeof OPT_IN_RESULT_FORMATS)[number];

/** The capability slice of a command spec or metadata record that decides its advertised formats. */
export interface ResultFormatCapability {
  /** The command's own render produces a table. */
  readonly rendersTable?: true;
  /** Pure metadata marker for commands that emit NDJSON frames (streaming or report). */
  readonly rendersNdjson?: true;
  /** The derived opt-in formats, precomputed on descriptors that carry no `rendersTable`. */
  readonly advertisedFormats?: ReadonlyArray<OptInResultFormat>;
  /** Frame schema of a command that streams output frames. */
  readonly streaming?: unknown;
  readonly streamingMode?: "live" | ((input: unknown) => "live" | undefined);
  /** Report frames a command supplies for `--format=ndjson` (see `NdjsonReport`). */
  readonly ndjsonReport?: unknown;
}

/** True when the command emits a frame sequence under `--format=json`. */
export const emitsFrames = (command?: ResultFormatCapability): boolean =>
  command?.streaming !== undefined || command?.streamingMode === "live";

/** The opt-in formats a command offers, in canonical order. */
export const advertisedOptInFormats = (command?: ResultFormatCapability): ReadonlyArray<OptInResultFormat> =>
  OPT_IN_RESULT_FORMATS.filter((format) => {
    switch (format) {
      case "table":
        return command?.rendersTable === true || command?.advertisedFormats?.includes("table") === true;
      case "ndjson":
        return (
          command?.rendersNdjson === true ||
          command?.advertisedFormats?.includes("ndjson") === true ||
          command?.ndjsonReport !== undefined ||
          emitsFrames(command)
        );
      default:
        return format satisfies never;
    }
  });

/** Every format a command honors: the universal set plus the opt-in formats it produces. */
export const commandResultFormats = (command?: ResultFormatCapability): ReadonlyArray<ResultFormat> => [
  ...UNIVERSAL_RESULT_FORMATS,
  ...advertisedOptInFormats(command),
];

export const supportsResultFormat = (
  command: ResultFormatCapability | undefined,
  format: ResultFormat,
): boolean => commandResultFormats(command).includes(format);

export type JsonControl =
  | { readonly mode: "off" }
  | { readonly mode: "list" }
  | { readonly mode: "keys"; readonly keys: readonly string[] };

export const JSON_CONTROL_OFF: JsonControl = { mode: "off" };

export const isResultFormat = (value: string): value is ResultFormat =>
  (RESULT_FORMATS as ReadonlyArray<string>).includes(value);

/**
 * Formats the command boundary serializes from the result envelope itself.
 * Everything else reaches the command's own `render`.
 */
export const isEnvelopeResultFormat = (value: ResultFormat | string | undefined): value is "json" | "yaml" =>
  value === "json" || value === "yaml";

/**
 * Formats whose stdout is read by a program: the envelope formats and the
 * `ndjson` frame sequence.
 */
export const isMachineResultFormat = (
  value: ResultFormat | string | undefined,
): value is "json" | "yaml" | "ndjson" => isEnvelopeResultFormat(value) || value === "ndjson";

export const universalFormatFlagDefs = {
  format: Flags.string({
    description: landoFlagSummary("--format"),
    options: [...UNIVERSAL_RESULT_FORMATS],
  }),
  json: Flags.boolean({
    char: "j",
    description: landoFlagSummary("-j"),
  }),
} as const;

/** Text and machine help hide these names from command-specific flags. */
export const UNIVERSAL_FORMAT_FLAG_NAMES: ReadonlySet<string> = new Set(Object.keys(universalFormatFlagDefs));

/** The flag-definition shape CLI and SDK command advertisements both use. */
export interface AdvertisedFlagDefinition {
  readonly name?: string;
  readonly attachedValue?: AttachedFlagValue;
  readonly description?: string;
  readonly type?: string;
  readonly valueType?: "string" | "integer";
  readonly char?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly multiple?: boolean;
  readonly options?: ReadonlyArray<string>;
  readonly default?: unknown;
  readonly required?: boolean;
  readonly helpValue?: string;
  readonly sensitive?: boolean;
}

export const attachedValueSuffix = (
  flag: Pick<AdvertisedFlagDefinition, "attachedValue" | "helpValue" | "valueType">,
): string =>
  flag.attachedValue === undefined
    ? ""
    : `=<${flag.helpValue ?? (flag.valueType === "integer" ? "integer" : "value")}>`;

type FormatFlagCarrier = ResultFormatCapability & {
  readonly flags?: Readonly<Record<string, AdvertisedFlagDefinition>> | undefined;
};

/**
 * Always advertise the command's resolved formats. Spreading over the merged
 * record keeps `format` in its original position in descriptors and reference.
 */
export const formatFlagDefsForCommand = (
  command: FormatFlagCarrier,
): Readonly<Record<string, AdvertisedFlagDefinition>> => {
  const declared = command.flags?.format;
  const format: AdvertisedFlagDefinition = {
    ...universalFormatFlagDefs.format,
    ...(declared ?? {}),
    options: [...commandResultFormats(command)],
  };
  const merged: Record<string, AdvertisedFlagDefinition> = {
    ...universalFormatFlagDefs,
    ...(command.flags ?? {}),
  };
  return { ...merged, format };
};
