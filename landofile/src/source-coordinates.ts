import type { ValidationIssueSource } from "@lando/sdk/schema";
import {
  LANDOFILE_YAML_POLICY,
  PLAIN_YAML_POLICY,
  type YamlDocument,
  type YamlNode,
  YamlReadError,
  readYamlDocument,
  yamlChild,
  yamlLine,
} from "@lando/sdk/yaml";
import type { SourceDocument } from "./provenance.ts";

type SourceText =
  | Pick<SourceDocument, "form" | "content">
  | { readonly form: "plain-yaml"; readonly content: string };
const documentsBySnapshot = new WeakMap<SourceText, YamlDocument | null>();
const locatedSource = (source: SourceText) => {
  const known = documentsBySnapshot.get(source);
  if (known !== undefined) return known;
  let doc: YamlDocument | null = null;
  if (source.form === "plain-yaml" || (source.form === "yaml" && !/^template:/m.test(source.content))) {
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

export const sourceCoordinates = (source: SourceText, path: readonly (string | number)[]) => {
  const doc = locatedSource(source);
  if (!doc) return {};
  let node: YamlNode = doc.root;
  let offset: number | undefined;
  for (const segment of path) {
    const child = yamlChild(node, segment);
    if (!child) return {};
    offset = "keySpan" in child ? child.keySpan.start : child.marker?.start;
    node = child.value;
  }
  if (offset === undefined) return {};
  const line = yamlLine(doc, offset);
  return { line: line.number, column: offset - line.start + 1 };
};

export const issueCoordinates = (
  source: ValidationIssueSource | undefined,
  documents: readonly SourceDocument[],
) => {
  if (!source || !("file" in source)) return {};
  const retained = documents.find(
    (document) => document.file === source.file && document.layer === source.layer,
  );
  return retained === undefined ? {} : sourceCoordinates(retained, source.path);
};
