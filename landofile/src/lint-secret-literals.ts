import {
  eligibleBindingPath,
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  valueOriginAt,
} from "@lando/sdk/landofile";
import {
  type ConfigLintViolation,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import {
  collectPublicCredentialValues,
  hasPublicNameSegment,
  isPublicDefaultCredential,
  isSecretStructuralName,
} from "@lando/sdk/secrets";
import { isAuthoredSensitiveLiteral, sensitiveLandofileOccurrences } from "./authored-literal.ts";
import { type LoadUnavailableSite, overlapsUnavailable } from "./lint-diagnostic.ts";
import { attributeLintIssue } from "./lint-source.ts";
import type { AuthoredDocument } from "./provenance.ts";
import { valueAtPath } from "./validation-suggestions.ts";

const SECRET_STORES_GUIDE = "https://docs.lando.dev/guides/config/secret-stores";

const unwrap = (value: unknown): unknown => {
  if (isLandofileReset(value)) return undefined;
  if (isLandofileOverride(value)) return unwrap(value.value);
  return value;
};

const envRecord = (node: unknown): Record<string, unknown> | undefined => {
  const value = unwrap(node);
  if (isPlainRecord(value)) return value;
  if (!Array.isArray(value)) return undefined;
  return Object.fromEntries(
    value.flatMap((entry) => {
      if (typeof entry !== "string") return [];
      const equals = entry.indexOf("=");
      return equals < 0 ? [] : [[entry.slice(0, equals), entry.slice(equals + 1)]];
    }),
  );
};

const occurrenceKey = (
  document: Record<string, unknown>,
  path: ValidationIssuePath,
  value: string,
): string | undefined => {
  const leaf = path.at(-1);
  if (typeof leaf === "string") return leaf;
  if (typeof leaf !== "number") return undefined;
  const raw = valueAtPath(document, path);
  if (typeof raw !== "string") return undefined;
  const equals = raw.indexOf("=");
  return equals >= 0 && raw.slice(equals + 1) === value ? raw.slice(0, equals) : undefined;
};

const isSecretLiteralEnvSite = (path: ValidationIssuePath): boolean =>
  eligibleBindingPath(path) && !(path[0] === "services" && path[2] === "creds");

const publicCredentialValuesAround = (
  document: Record<string, unknown>,
  path: ValidationIssuePath,
): ReadonlySet<string> => {
  if (path[0] === "services" && typeof path[1] === "string") {
    const services = unwrap(document.services);
    const service = isPlainRecord(services) ? unwrap(services[path[1]]) : undefined;
    if (!isPlainRecord(service)) {
      return collectPublicCredentialValues(envRecord(valueAtPath(document, path.slice(0, -1))));
    }
    const creds = unwrap(service.creds);
    return collectPublicCredentialValues(
      envRecord(service.environment),
      isPlainRecord(creds) ? creds : undefined,
    );
  }
  return collectPublicCredentialValues(envRecord(valueAtPath(document, path.slice(0, -1))));
};

export const secretLiteralWarnings = (
  document: AuthoredDocument,
  unavailable?: readonly LoadUnavailableSite[],
): readonly ConfigLintViolation[] => {
  const merged = document.value;
  if (!isPlainRecord(merged)) return [];
  const findings: ConfigLintViolation[] = [];
  for (const { path, value } of sensitiveLandofileOccurrences(merged)) {
    if (unavailable?.length && overlapsUnavailable(path, unavailable)) continue;
    if (!isSecretLiteralEnvSite(path)) continue;
    const key = occurrenceKey(merged, path, value);
    if (key === undefined || !isSecretStructuralName(key) || hasPublicNameSegment(key)) continue;
    if (value.trim().length === 0) continue;
    if (isPublicDefaultCredential(value) || publicCredentialValuesAround(merged, path).has(value)) continue;
    if (!isAuthoredSensitiveLiteral(merged, document.provenance, path, value)) continue;
    const source = valueOriginAt(document.provenance.origins, path).source;
    const authored = document.provenance.documents.find(
      ({ file, layer }) => file === source.file && layer === source.layer,
    );
    if (authored?.origin === "remote") continue;
    findings.push(
      attributeLintIssue(
        {
          rule: "env.committed-secret-literal",
          severity: "warning",
          path,
          message: `${key} is a secret-named environment value written as a literal at ${formatValidationIssuePath(path)} in ${source.file} (${source.layer} layer).`,
          suggestion: `Set ${key} to \${secret:${key}}, or move the value to .lando.local.yml or an env file. See ${SECRET_STORES_GUIDE}.`,
          source,
        },
        "effective",
        document.provenance.documents,
      ),
    );
  }
  return findings;
};
