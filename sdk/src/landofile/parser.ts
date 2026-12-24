import { Effect } from "effect";

import { LandofileParseError } from "../errors/index.ts";
import {
  LANDOFILE_YAML_POLICY,
  type YamlValueHooks,
  readYamlDocument,
  yamlDocumentValue,
} from "../yaml/reader.ts";
import { isLandofileOverride, isMergeDirective, override, reset } from "./merge-directives.ts";
import { type ParseCoordinates, yamlParseFailure } from "./parse-diagnostic.ts";
import { landofilePolicyPath } from "./variant-path.ts";

export type LoadHint = "string" | "yaml" | "json" | "binary";

export interface ParseOptions {
  readonly file: string;
  readonly content: string;
  readonly cwd: string;
  /** Omit for source text. Extracted YAML must preserve lines and may adjust columns. */
  readonly coordinates?: ParseCoordinates;
  readonly limits?: {
    readonly maxContentBytes?: number;
    readonly maxDepth?: number;
  };
}

type LandofileValueHooks = YamlValueHooks & Required<Pick<YamlValueHooks, "plainScalar">>;

export const landofileValueHooks = Object.freeze<LandofileValueHooks>({
  tag: (name, value) => (name === "!override" ? override(value) : reset()),
  plainScalar: (spelling, path) => {
    if (!/^0[0-7]+$/u.test(spelling)) return undefined;
    const site = landofilePolicyPath(path);
    if (site[0] !== "services" || typeof site[1] !== "string") return undefined;
    const buildSecret =
      site[2] === "build" &&
      site[3] === "secrets" &&
      typeof site[4] === "number" &&
      site.length === 6 &&
      site[5] === "mode";
    if (buildSecret) return Number.parseInt(spelling, 8);
    if (typeof site[3] !== "number") return undefined;
    const grant = (site[2] === "configs" || site[2] === "secrets") && site.length === 5 && site[4] === "mode";
    const tmpfs = site[2] === "volumes" && site[4] === "tmpfs" && site.length === 6 && site[5] === "mode";
    return grant || tmpfs ? Number.parseInt(spelling, 8) : undefined;
  },
});

const parseYaml = ({ content, file, limits }: ParseOptions): Record<string, unknown> => {
  const document = readYamlDocument(content, LANDOFILE_YAML_POLICY, {
    ...(limits?.maxContentBytes === undefined ? {} : { maxBytes: limits.maxContentBytes }),
    ...(limits?.maxDepth === undefined ? {} : { maxDepth: limits.maxDepth }),
  });
  const resolved = yamlDocumentValue(document, landofileValueHooks);
  const check = (value: unknown, member: boolean): void => {
    if (isMergeDirective(value)) {
      if (!member)
        throw new LandofileParseError({
          filePath: file,
          line: undefined,
          column: undefined,
          message:
            "Merge directives require a mapping member, not a document root, sequence element, or another directive.",
          remediation: "Override the containing collection or apply !reset to a mapping key.",
        });
      if (isLandofileOverride(value)) check(value.value, false);
    } else if (Array.isArray(value)) {
      for (const entry of value) check(entry, false);
    } else if (typeof value === "object" && value !== null) {
      for (const entry of Object.values(value)) check(entry, true);
    }
  };
  check(resolved, false);
  return resolved;
};

export const parseLandofile = (
  options: ParseOptions,
): Effect.Effect<Record<string, unknown>, LandofileParseError> =>
  Effect.try({
    try: () => parseYaml(options),
    catch: (cause) => yamlParseFailure(cause, options.file, options.content, options.coordinates),
  });
