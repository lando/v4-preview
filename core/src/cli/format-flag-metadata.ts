import { type ResultFormatCapability, UNIVERSAL_RESULT_FORMATS, commandResultFormats } from "./format-flags";
import { type AttachedFlagValue, Flags } from "./spec/metadata";

export const universalFormatFlagDefs = {
  format: Flags.string({
    description: "Output format.",
    options: [...UNIVERSAL_RESULT_FORMATS],
  }),
  json: Flags.boolean({
    char: "j",
    description: "Shortcut for --format=json.",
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
 * record keeps `format` in its original position in manifests and reference.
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
