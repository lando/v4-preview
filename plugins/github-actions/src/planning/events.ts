import { isBoolean, isMapping, isNumber, isSequence, isString } from "@actions/workflow-parser";
import type { MappingToken, TemplateToken } from "@actions/workflow-parser/templates/tokens/index";
import type { EventFilter, EventTrigger, FilterKind, InputDefinition } from "../events/index.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";

const filterKinds: readonly FilterKind[] = [
  "branches",
  "branches-ignore",
  "tags",
  "tags-ignore",
  "paths",
  "paths-ignore",
  "types",
];
const strings = (token: TemplateToken): readonly string[] =>
  isString(token)
    ? [token.value]
    : isSequence(token)
      ? [...token].filter(isString).map((item) => item.value)
      : [];
const scalar = (token: TemplateToken | undefined): string | number | boolean | undefined =>
  token === undefined
    ? undefined
    : isString(token) || isBoolean(token) || isNumber(token)
      ? token.value
      : undefined;
const mappingEntries = (
  token: TemplateToken | undefined,
): readonly [string, MappingToken | undefined, TemplateToken][] =>
  token !== undefined && isMapping(token)
    ? [...token].map(({ key, value }) => [key.toString(), isMapping(value) ? value : undefined, key])
    : [];
const inputType = (value: string | number | boolean | undefined): InputDefinition["type"] =>
  value === "boolean" || value === "number" || value === "choice" || value === "environment"
    ? value
    : "string";

const trigger = (name: string, key: TemplateToken, settings: TemplateToken | undefined, file: string) => {
  const filters: Partial<Record<FilterKind, EventFilter>> = {};
  const fields = settings !== undefined && isMapping(settings) ? settings : undefined;
  for (const pair of fields ?? []) {
    const kind = filterKinds.find((candidate) => candidate === pair.key.toString());
    if (kind !== undefined)
      filters[kind] = { patterns: strings(pair.value), source: tokenSource(pair.key, file) };
  }
  const result: EventTrigger = { name, source: tokenSource(key, file), filters };
  if (name === "schedule" && settings !== undefined && isSequence(settings))
    return {
      ...result,
      schedules: [...settings].flatMap((entry) => {
        const cron = isMapping(entry) ? scalar(entry.find("cron")) : undefined;
        return typeof cron === "string" ? [cron] : [];
      }),
    };
  if (name !== "workflow_dispatch" && name !== "workflow_call") return result;
  const inputs = Object.fromEntries(
    mappingEntries(fields?.find("inputs")).map(([input, definition, inputKey]): [string, InputDefinition] => {
      const fallback = scalar(definition?.find("default"));
      const options = definition?.find("options");
      return [
        input,
        {
          source: tokenSource(inputKey, file),
          type: inputType(scalar(definition?.find("type"))),
          required: scalar(definition?.find("required")) === true,
          ...(fallback === undefined ? {} : { default: fallback }),
          ...(options === undefined ? {} : { options: strings(options) }),
        },
      ];
    }),
  );
  const secrets = Object.fromEntries(
    mappingEntries(fields?.find("secrets")).map(([secret, definition]) => [
      secret,
      { required: scalar(definition?.find("required")) === true },
    ]),
  );
  return { ...result, inputs, ...(name === "workflow_call" ? { secrets } : {}) };
};

/** Read every declared trigger from the original `on` token, keeping filter order and source locations. */
export const workflowEventTriggers = (parsed: ParsedWorkflowLanguage): readonly EventTrigger[] => {
  const on = isMapping(parsed.token) ? parsed.token.find("on") : undefined;
  const file = parsed.source.file;
  if (on === undefined) return [];
  if (isString(on)) return [trigger(on.value, on, undefined, file)];
  if (isSequence(on))
    return [...on].filter(isString).map((name) => trigger(name.value, name, undefined, file));
  if (isMapping(on)) return [...on].map(({ key, value }) => trigger(key.toString(), key, value, file));
  return [];
};
