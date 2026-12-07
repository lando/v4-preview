import { splitMappingEntry } from "@lando/sdk/landofile";
import type { ConfigLintRuleId, ConfigLintViolation, ValidationIssue } from "@lando/sdk/schema";
import { YamlScalarSyntaxError } from "@lando/sdk/yaml";
import { type LandofileProvenance, type SourceDocument, provenanceOf } from "./provenance.ts";
import { getLandofileValueSource } from "./validation.ts";

export const attributeEffectiveLintIssue = (
  value: object,
  issue: ValidationIssue & { readonly rule: ConfigLintRuleId; readonly severity?: "error" | "warning" },
  provenance: LandofileProvenance | undefined = provenanceOf(value),
): ConfigLintViolation => {
  const source =
    issue.source ??
    (issue.path[0] === "pluginEndpoints" ? undefined : getLandofileValueSource(provenance, issue.path));
  return attributeLintIssue(
    { ...issue, severity: issue.severity ?? "error", ...(source === undefined ? {} : { source }) },
    "effective",
    provenance?.documents ?? [],
  );
};

export const sourceCoordinates = (
  source: Pick<SourceDocument, "form" | "content">,
  path: readonly (string | number)[],
) => {
  if (source.form !== "yaml" || /^template:/m.test(source.content)) return {};
  const parents: { indent: number; path: readonly (string | number)[] }[] = [];
  const indexes = new Map<string, number>();
  const lines = source.content.split(/\r?\n/u);
  const matches = (current: readonly (string | number)[]) =>
    current.length === path.length && current.every((part, position) => part === path[position]);
  for (const [index, line] of lines.entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    while (parents.length > 0 && (parents[parents.length - 1]?.indent ?? -1) >= indent) parents.pop();
    const parent = parents[parents.length - 1]?.path ?? [];
    const sequence = /^\s*-\s+/.test(line);
    let key: string | undefined;
    try {
      key = splitMappingEntry(line.trimStart().replace(/^-\s+/, ""))?.key;
    } catch (error) {
      // Retained text can contain malformed YAML or mapping-like block scalar content.
      if (!(error instanceof YamlScalarSyntaxError)) throw error;
    }
    let current = parent;
    if (sequence) {
      const identity = JSON.stringify(parent);
      const next = (indexes.get(identity) ?? -1) + 1;
      indexes.set(identity, next);
      current = [...parent, next];
      if (matches(current)) return { line: index + 1, column: indent + 1 };
      if (key !== undefined) parents.push({ indent, path: current });
    }
    if (key !== undefined) current = [...current, key];
    if (matches(current)) return { line: index + 1, column: indent + 1 };
    parents.push({ indent: sequence && key !== undefined ? indent + 2 : indent, path: current });
  }
  return {};
};

// A finding is classified by rule and severity. The decoder kind is not part of that contract, and
// scopes decode different inputs, so keeping it would split one defect into per-scope findings.
export const attributeLintIssue = (
  {
    kind: _kind,
    ...issue
  }: ValidationIssue & Partial<Pick<ConfigLintViolation, "rule" | "reason" | "severity">>,
  scope: "fragment" | "effective",
  documents: readonly SourceDocument[],
): ConfigLintViolation => {
  const source = issue.source;
  const retained =
    source === undefined
      ? undefined
      : documents.find(
          (document) => "file" in source && document.file === source.file && document.layer === source.layer,
        );
  return {
    ...issue,
    rule: issue.rule ?? "landofile.validation",
    severity: issue.severity ?? "error",
    scopes: [scope],
    ...(retained === undefined || source === undefined ? {} : sourceCoordinates(retained, source.path)),
  };
};
