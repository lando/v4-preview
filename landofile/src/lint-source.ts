import type { ConfigLintRuleId, ConfigLintViolation, ValidationIssue } from "@lando/sdk/schema";
import {
  LANDOFILE_YAML_POLICY,
  type YamlDocument,
  type YamlNode,
  YamlReadError,
  readYamlDocument,
  yamlChild,
  yamlLine,
} from "@lando/sdk/yaml";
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

type SourceText = Pick<SourceDocument, "form" | "content">;
// Findings from this snapshot share the read, including a failed read. A new snapshot owns new text.
const locations = new WeakMap<SourceText, YamlDocument | null>();
const locatedSource = (source: SourceText) => {
  const known = locations.get(source);
  if (known !== undefined) return known;
  let doc: YamlDocument | null = null;
  if (source.form === "yaml" && !/^template:/m.test(source.content)) {
    try {
      doc = readYamlDocument(source.content, LANDOFILE_YAML_POLICY);
    } catch (error) {
      if (!(error instanceof YamlReadError)) throw error;
    }
  }
  locations.set(source, doc);
  return doc;
};

export const sourceCoordinates = (source: SourceText, path: readonly (string | number)[]) => {
  const doc = locatedSource(source);
  if (!doc) return {};
  let node: YamlNode = doc.root;
  let offset: number | undefined;
  for (const segment of path) {
    const child = yamlChild(node, segment);
    if (!child) return {};
    offset =
      "keySpan" in child
        ? child.keySpan.start
        : node.kind === "sequence" && node.style === "block" && typeof segment === "number"
          ? node.items[segment]?.marker.start
          : undefined;
    node = child.value;
  }
  if (offset === undefined) return {};
  const line = yamlLine(doc, offset);
  return { line: line.number, column: offset - line.start + 1 };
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
