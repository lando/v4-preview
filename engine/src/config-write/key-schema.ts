import { ConfigKeyNotFoundError } from "@lando/sdk/errors";
import {
  ConfigKeyDescription,
  type ValidationIssuePath,
  describeJsonSchemaPath,
  formatValidationIssuePath,
  getJsonSchema,
  parseConfigSelector,
  renamedConfigKey,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { parseConfigPath } from "./selector.ts";

export type ConfigSchemaName = "GlobalConfig" | "LandofileShape";

const CONFIG_DOCUMENTS = {
  installation: { schema: "GlobalConfig", label: "config.yml", command: "lando config describe" },
  app: { schema: "LandofileShape", label: "Landofile", command: "lando app:config describe" },
  global: { schema: "LandofileShape", label: "Global Landofile", command: "lando global:config describe" },
} as const satisfies Record<string, { schema: ConfigSchemaName; label: string; command: string }>;
export type ConfigDocumentKind = keyof typeof CONFIG_DOCUMENTS;

export const ConfigDescribeResultSchema = Schema.Struct({
  subcommand: Schema.Literal("describe"),
  ...ConfigKeyDescription.fields,
});
export type ConfigDescribeResult = typeof ConfigDescribeResultSchema.Type;
type InspectionSchema = ConfigSchemaName | "LandofileAuthoringShape";
const documents = new Map<InspectionSchema, ReturnType<typeof getJsonSchema>>();
const documentFor = (name: InspectionSchema) => {
  const cached = documents.get(name);
  if (cached !== undefined) return cached;
  const document = getJsonSchema(name);
  documents.set(name, document);
  return document;
};

const descriptionFor = (name: ConfigSchemaName, path: ValidationIssuePath) => {
  const authored = name === "LandofileShape" && (path.length === 0 || path[0] === "variants");
  return describeJsonSchemaPath(
    documentFor(authored ? "LandofileAuthoringShape" : name),
    path,
    (description, kinds, ambiguousBooleans) => ({
      description,
      takesCollection: kinds.has("array") || kinds.has("object"),
      ambiguousBooleans,
    }),
  );
};

/**
 * A `[field=value]` segment describes any entry of its list, so the description names keys the way the
 * selector spelled them rather than by the stand-in index.
 */
const selectedEntryKeys = (
  description: ConfigKeyDescription,
  key: string | undefined,
  path: ValidationIssuePath,
): ConfigKeyDescription => {
  const selectsEntry = parseConfigSelector(key ?? "")?.some((segment) => segment._tag === "Match") === true;
  if (key === undefined || !selectsEntry) return description;
  const prefix = formatValidationIssuePath(path);
  const respell = (described: string) => `${key}${described.slice(prefix.length)}`;
  return {
    ...description,
    key,
    ...(description.keys === undefined
      ? {}
      : { keys: description.keys.map((entry) => ({ ...entry, key: respell(entry.key) })) }),
  };
};

export const describeConfigKey = Effect.fn("Config.describeKey")(function* (
  kind: ConfigDocumentKind,
  key: string | undefined,
) {
  const document = CONFIG_DOCUMENTS[kind];
  const path =
    key === undefined || key === "" ? [] : yield* Effect.fromResult(parseConfigPath(key, document.label));
  const description = descriptionFor(document.schema, path);
  if (Result.isSuccess(description)) {
    const { description: described, takesCollection, ambiguousBooleans } = description.success;
    const selected = selectedEntryKeys(described, key, path);
    if (path.length === 0 || (kind === "installation" && path[0] === "hostEvents")) return selected;
    const guidance: string[] = [];
    if (ambiguousBooleans.length > 0) {
      const spellings = ambiguousBooleans.map((spelling) => `\`${spelling}\``).join(" or ");
      guidance.push(`To keep ${spellings} as text, use \`--type string\`.`);
    }
    if (takesCollection)
      guidance.push("For multiline YAML, pass `--value-file <path> --type yaml` (`-` reads stdin).");
    if (guidance.length === 0) return selected;
    return {
      ...selected,
      description: [selected.description, `CLI set: ${guidance.join(" ")}`].filter(Boolean).join("\n\n"),
    };
  }
  const { parent, ...failure } =
    (kind === "installation" ? unknownConfigKey(path) : undefined) ?? description.failure;
  const parentKey = formatValidationIssuePath(parent);
  return yield* Effect.fail(
    new ConfigKeyNotFoundError({
      message: `Config key \`${key}\` was not found in ${document.label}.`,
      key: key ?? "",
      document: document.label,
      ...failure,
      remediation: `Run \`${document.command}${parentKey === "" ? "" : ` ${parentKey}`}\` to list the valid keys${parentKey === "" ? "" : ` under ${parentKey}`}.`,
    }),
  );
});

export const configKeyWriteShape = (name: ConfigSchemaName, path: ValidationIssuePath) => {
  const parsed = descriptionFor(name, path);
  if (Result.isSuccess(parsed)) {
    const { description, takesCollection } = parsed.success;
    return { summary: description.summary, takesCollection };
  }
};

/** Where `path` leaves the `config.yml` schema, or undefined when it names a real key. */
export const unknownConfigKey = (path: ValidationIssuePath) => {
  const description = descriptionFor("GlobalConfig", path);
  if (Result.isSuccess(description)) return undefined;
  const suggestion = renamedConfigKey(path) ?? description.failure.suggestion;
  return { ...description.failure, ...(suggestion === undefined ? {} : { suggestion }) };
};

export const isAppOnlyConfigKey = (key: string): boolean => {
  const app = descriptionFor("LandofileShape", []);
  const host = descriptionFor("GlobalConfig", []);
  return (
    Result.isSuccess(app) &&
    Result.isSuccess(host) &&
    (app.success.description.keys ?? []).some((entry) => entry.key === key) &&
    !(host.success.description.keys ?? []).some((entry) => entry.key === key)
  );
};
