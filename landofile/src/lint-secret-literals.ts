import {
  eligibleBindingPath,
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
} from "@lando/sdk/landofile";
import { type ConfigLintViolation, LANDO_DOCS_URL, type ValidationIssuePath } from "@lando/sdk/schema";
import {
  hasPublicNameSegment,
  isPublicDefaultCredential,
  isSecretStructuralName,
  parseSecretReference,
} from "@lando/sdk/secrets";
import { Result } from "effect";
import { authoredPublicCredentialValues, isCommittedYamlSource } from "./authored-literal.ts";
import { attributeLintIssue } from "./lint-source.ts";
import type { SourceDocument } from "./provenance.ts";

const SECRET_STORES_GUIDE = `${LANDO_DOCS_URL}guides/config/secret-stores/#keep-secret-named-values-out-of-git`;

type EnvLiteral = { readonly path: ValidationIssuePath; readonly name: string; readonly value: string };

/** Map entries and `NAME=value` list entries at a `${secret:...}` binding site, as authored. */
function* bindingSiteLiterals(node: unknown, path: ValidationIssuePath = []): Generator<EnvLiteral> {
  if (isLandofileReset(node)) return;
  if (isLandofileOverride(node)) {
    yield* bindingSiteLiterals(node.value, path);
    return;
  }
  const entries: [string | number, unknown][] = Array.isArray(node)
    ? [...node.entries()]
    : isPlainRecord(node)
      ? Object.entries(node)
      : [];
  for (const [key, child] of entries) {
    const childPath = [...path, key];
    const value = isLandofileOverride(child) ? child.value : child;
    if (!eligibleBindingPath(childPath)) yield* bindingSiteLiterals(child, childPath);
    else if (typeof key === "string" && (typeof value === "string" || typeof value === "number"))
      yield { path: childPath, name: key, value: String(value) };
    else if (typeof key === "number" && typeof value === "string") {
      const equals = value.indexOf("=");
      if (equals > 0) yield { path: childPath, name: value.slice(0, equals), value: value.slice(equals + 1) };
    }
  }
}

const suggestion = (path: ValidationIssuePath, name: string): string => {
  const reference = Result.isSuccess(parseSecretReference(name))
    ? `Set ${name} to \${secret:${name}}`
    : "Replace the value with a ${secret:...} reference";
  const elsewhere = path[0] === "services" ? ".lando.local.yml or an env file" : ".lando.local.yml";
  return `${reference}, or move the value to ${elsewhere}. See ${SECRET_STORES_GUIDE}.`;
};

/**
 * Secret-named values written as literals in the app's committed Landofile YAML, read file by file
 * as authored: a value another layer overrides is still reported, because git keeps it. Docker
 * Compose files are skipped, since `${secret:...}` would break them for `docker compose`, and so
 * are fragments from outside the app tree.
 */
export const secretLiteralWarnings = (
  documents: readonly SourceDocument[],
  composed: unknown,
): readonly ConfigLintViolation[] => {
  const committed = documents.filter(
    (source) =>
      isCommittedYamlSource(source) &&
      (source.include === undefined ||
        (source.include.location === "app" && source.include.kind !== "compose")),
  );
  const publicValues = new Set(authoredPublicCredentialValues(composed));
  for (const source of committed) {
    for (const value of authoredPublicCredentialValues(source.document)) publicValues.add(value);
  }
  return committed.flatMap((source) =>
    [...bindingSiteLiterals(source.document)].flatMap(({ path, name, value }) => {
      if (path[0] === "services" && path[2] === "creds") return [];
      if (!isSecretStructuralName(name) || hasPublicNameSegment(name)) return [];
      if (value.trim().length === 0 || value.includes("{{") || value.includes("${")) return [];
      if (isPublicDefaultCredential(value) || publicValues.has(value)) return [];
      return [
        attributeLintIssue(
          {
            rule: "env.committed-secret-literal",
            severity: "warning",
            path,
            message: `${name} is a secret-named value written as a literal in a committed Landofile.`,
            suggestion: suggestion(path, name),
            source: { file: source.file, layer: source.layer, path },
          },
          "fragment",
          [source],
        ),
      ];
    }),
  );
};
