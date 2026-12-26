import {
  isPlainRecord,
  landofileValueHooks,
  resolveLayerMergeRule,
  routeFilterIdentity,
} from "@lando/sdk/landofile";
import {
  LandofileShape,
  type ValidationIssuePath,
  type ValidationIssueSource,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import {
  LANDOFILE_YAML_POLICY,
  PLAIN_YAML_POLICY,
  type YamlDocument,
  type YamlNode,
  YamlReadError,
  readYamlDocument,
  yamlChild,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import type { SourceDocument } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";

import { valueAtPath } from "./validation-suggestions.ts";

type SourceText =
  | Pick<SourceDocument, "form" | "content">
  | { readonly form: "plain-yaml"; readonly content: string };
const documentsBySnapshot = new WeakMap<SourceText, YamlDocument | null>();
const locatedSource = (source: SourceText) => {
  const known = documentsBySnapshot.get(source);
  if (known !== undefined) return known;
  let doc: YamlDocument | null = null;
  if (
    source.form === "plain-yaml" ||
    (source.form === "yaml" && detectTemplateDirective(source.content) === undefined)
  ) {
    try {
      doc = readYamlDocument(
        source.content,
        source.form === "plain-yaml" ? PLAIN_YAML_POLICY : LANDOFILE_YAML_POLICY,
      );
    } catch (error) {
      if (!(error instanceof YamlReadError)) throw error;
    }
  }
  documentsBySnapshot.set(source, doc);
  return doc;
};

/** Whether the permission mode at `path` was written in octal, wherever an alias or merge key takes it from. */
export const isOctalMode = (source: SourceText, path: ValidationIssuePath, mode: number): boolean => {
  const doc = locatedSource(source);
  // TypeScript and templates don't keep a value's spelling, so any matching octal in the file counts.
  if (!doc) return new RegExp(`\\b0[oO]?0*${mode.toString(8)}\\b`, "u").test(source.content);
  const spelled = yamlDocumentValue(doc, {
    ...landofileValueHooks,
    plainScalar: (spelling, at) =>
      landofileValueHooks.plainScalar(spelling, at) === undefined ? undefined : "octal",
  });
  return valueAtPath(spelled, path) === "octal";
};

export const knownCoordinates = ({
  line,
  column,
}: {
  readonly line?: number | undefined;
  readonly column?: number | undefined;
}) => ({
  ...(line === undefined ? {} : { line }),
  ...(column === undefined ? {} : { column }),
});

export const sourceCoordinates = (
  source: SourceText,
  path: ValidationIssuePath,
  target: "entry" | "value" = "entry",
) => {
  const doc = locatedSource(source);
  if (!doc) return {};
  let node: YamlNode | undefined = doc.root;
  let offset: number | undefined;
  for (const segment of path) {
    if (node === undefined) return {};
    const child = yamlChild(node, segment);
    if (!child) return {};
    node = child.value;
    if (target === "value") {
      while (node?.kind === "tagged" && node.mode === "wrap") node = node.payload;
      offset = node?.anchor?.valueStart ?? node?.start;
    } else {
      offset = "keySpan" in child ? child.keySpan.start : (child.marker ?? child.value).start;
    }
  }
  if (offset === undefined) return {};
  const line = yamlLine(doc, offset);
  return { line: line.number, column: offset - line.start + 1 };
};

export const issueCoordinates = (
  source: ValidationIssueSource | undefined,
  documents: readonly SourceDocument[],
  target?: "entry" | "value",
) => {
  if (!source || !("file" in source)) return {};
  const retained = documents.find(
    (document) => document.file === source.file && document.layer === source.layer,
  );
  if (retained === undefined) return {};
  const displayPath = authoredSelector(retained, retained.document, source.path);
  return {
    ...sourceCoordinates(retained, source.path, target),
    ...(displayPath === undefined ? {} : { displayPath }),
  };
};

/** Only suggest a selector that identifies the entry in the file the author can edit. */
export const authoredSelector = (
  source: SourceText,
  document: unknown,
  path: ValidationIssuePath,
): string | undefined => {
  for (const [position, index] of path.entries()) {
    if (typeof index !== "number") continue;
    const prefix = path.slice(0, position);
    const rule = resolveLayerMergeRule(LandofileShape, prefix);
    const { descriptor } = rule;
    if (
      descriptor.kind !== "keyed" ||
      descriptor.identity === "route-match" ||
      descriptor.identity === "dependency-service" ||
      descriptor.identity === "extension-name"
    )
      continue;
    const list = valueAtPath(document, prefix);
    if (!Array.isArray(list)) continue;
    const entry: unknown = list[index];
    if (!isPlainRecord(entry)) continue;
    const field =
      descriptor.identity === "log-id"
        ? "id"
        : descriptor.identity === "filter-name-or-kind"
          ? routeFilterIdentity(entry)?.kind
          : "name";
    if (!field || !Object.hasOwn(entry, field) || path[position + 1] === field) continue;
    const value = entry[field];
    const key = rule.key(entry);
    if (key === undefined || typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}$]|\{\{/u.test(value)) continue;
    // A shorthand or derived id can collide with the merge key. A named filter can also
    // match an unnamed filter's kind selector despite having a different merge key.
    if (
      list.some(
        (other: unknown, i) =>
          i !== index &&
          (rule.key(other) === key ||
            (isPlainRecord(other) && Object.hasOwn(other, field) && other[field] === value)),
      )
    )
      continue;
    if (sourceCoordinates(source, [...prefix, index, field]).line === undefined) continue;
    const literal = /^[A-Za-z0-9_.-]+$/u.test(value) ? value : JSON.stringify(value);
    const suffix = formatValidationIssuePath(path.slice(position + 1));
    return `${formatValidationIssuePath(prefix)}[${field}=${literal}]${suffix && !suffix.startsWith("[") ? "." : ""}${suffix}`;
  }
  return undefined;
};
