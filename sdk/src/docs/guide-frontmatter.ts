import { Result, Schema } from "effect";
import { withDefaultKey } from "../schema/default-key.ts";

import { DeprecationNotice, DeprecationSeverity } from "../schema/deprecation.ts";
import { KEBAB_CASE_ID_PATTERN, patternString } from "../schema/string-forms.ts";
import { GuideSkip, GuideTimeout } from "./guide-execution-fields.ts";

export { DeprecationNotice, DeprecationSeverity };

export const GuideId = patternString(KEBAB_CASE_ID_PATTERN, {
  message: "Guide id must be lowercase kebab-case (a-z, 0-9, hyphen).",
  toJsonSchema: () => ({ pattern: KEBAB_CASE_ID_PATTERN.source }),
}).annotate({ identifier: "GuideId" });
export type GuideId = typeof GuideId.Type;

export const GuidePlatform = Schema.Literals([
  "darwin",
  "darwin-x64",
  "darwin-arm64",
  "linux",
  "linux-x64",
  "linux-arm64",
  "win32",
  "win32-x64",
  "win32-arm64",
  "wsl",
  "wsl-x64",
  "wsl-arm64",
]).annotate({
  description:
    "Host platform allowed to run a scenario. Add a CPU architecture (`linux-x64`) to require it. A `linux` entry also matches WSL hosts.",
});
export type GuidePlatform = typeof GuidePlatform.Type;

const TabAxisValue = patternString(KEBAB_CASE_ID_PATTERN, {
  message: "Axis values must be lowercase kebab-case (a-z, 0-9, hyphen).",
  toJsonSchema: () => ({ pattern: KEBAB_CASE_ID_PATTERN.source }),
});

const TabAxis = Schema.Array(TabAxisValue).pipe(
  Schema.check(Schema.isMinLength(1, { message: "An axis must declare at least one value." })),
  Schema.check(
    Schema.makeFilter((values) => new Set(values).size === values.length, {
      message: "Axis values must be unique.",
      toJsonSchema: () => [{}, true],
    }),
  ),
);

const AxisName = patternString(KEBAB_CASE_ID_PATTERN, {
  message: "Axis names must be lowercase kebab-case (a-z, 0-9, hyphen).",
  toJsonSchema: () => ({ pattern: KEBAB_CASE_ID_PATTERN.source }),
});

const Axes = Schema.Record(AxisName, TabAxis).pipe(
  Schema.check(
    Schema.makeFilter((axes) => Object.keys(axes).length >= 1, {
      message: "`axes:` must declare at least one axis.",
      toJsonSchema: () => [{}, true],
    }),
  ),
);

const GuideVariantOverride = Schema.Struct({
  skip: Schema.optionalKey(GuideSkip),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  platforms: Schema.optionalKey(Schema.Array(GuidePlatform)),
});

const Variants = Schema.Record(Schema.String, GuideVariantOverride);

const cartesianCells = (axes: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> =>
  axes
    .reduce<ReadonlyArray<ReadonlyArray<string>>>(
      (cells, values) => cells.flatMap((prefix) => values.map((value) => [...prefix, value])),
      [[]],
    )
    .map((cell) => cell.join("."));

const validVariantKeys = (frontmatter: {
  readonly tabs?: ReadonlyArray<string> | undefined;
  readonly axes?: { readonly [axis: string]: ReadonlyArray<string> } | undefined;
}): ReadonlyArray<string> => {
  if (frontmatter.tabs !== undefined) return cartesianCells([frontmatter.tabs]);
  if (frontmatter.axes !== undefined) return cartesianCells(Object.values(frontmatter.axes));
  return [];
};

export const GuideFrontmatter = Schema.Struct({
  id: GuideId,
  defaultLayer: Schema.optionalKey(Schema.Literals(["scenario", "e2e"])),
  provider: Schema.optionalKey(Schema.Literal("test")),
  timeout: GuideTimeout.pipe(withDefaultKey(60000, { description: "Guide timeout in milliseconds." })),
  platforms: Schema.optionalKey(Schema.Array(GuidePlatform)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  tabs: Schema.optionalKey(TabAxis),
  axes: Schema.optionalKey(Axes),
  variants: Schema.optionalKey(Variants),
  skip: Schema.optionalKey(GuideSkip),
  deprecated: Schema.optionalKey(DeprecationNotice),
}).annotate({
  identifier: "GuideFrontmatter",
  title: "Guide Frontmatter",
  description: "Executable guide frontmatter.",
});
export type GuideFrontmatter = typeof GuideFrontmatter.Type;

// Cross-field rules refine decode only; the exported schema stays a plain struct so its published JSON Schema keeps a single named definition.
const GuideFrontmatterChecked = GuideFrontmatter.pipe(
  Schema.check(
    Schema.makeFilter((frontmatter) => frontmatter.tabs === undefined || frontmatter.axes === undefined, {
      message: "`tabs:` and `axes:` are mutually exclusive; declare a single axis form.",
    }),
  ),
  Schema.check(
    Schema.makeFilter(
      (frontmatter) => {
        if (frontmatter.variants === undefined) return true;
        const valid = new Set(validVariantKeys(frontmatter));
        return Object.keys(frontmatter.variants).every((key) => valid.has(key));
      },
      {
        message: "Every `variants:` key must match a Cartesian cell of the declared `tabs:`/`axes:` values.",
      },
    ),
  ),
);

export const decodeGuideFrontmatterEither = (
  input: unknown,
): Result.Result<GuideFrontmatter, Schema.SchemaError> =>
  Schema.decodeUnknownResult(GuideFrontmatterChecked)(input, { onExcessProperty: "error" });

export const decodeGuideFrontmatter = (input: unknown): GuideFrontmatter => {
  const decoded = decodeGuideFrontmatterEither(input);
  if (Result.isFailure(decoded)) throw decoded.failure;
  return decoded.success;
};
