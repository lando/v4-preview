import { serviceLeafCertificatePaths } from "@lando/sdk/certificates";
import { sha256Hex } from "@lando/sdk/digest";
import { type AppPlan, EnvironmentValue, type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import {
  collectPublicCredentialValues,
  isPublicDefaultCredential,
  isSecretEnvName,
  isSecretStructuralName,
  isTokenCountField,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { nonEmpty } from "./heuristic-values.ts";
import { collectProxyCredentialValues } from "./service.ts";

type Candidate = {
  readonly path: ReadonlyArray<string | number>;
  readonly value: EnvironmentValue;
};

/** Proxy URL credentials live under ordinary proxy keys rather than secret-named ones. */
const PROXY_ENV_KEYS: ReadonlySet<string> = new Set(["http_proxy", "https_proxy", "all_proxy", "ftp_proxy"]);

export const collectProxyUrls = (
  environment: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<string> => {
  if (environment === undefined) return [];
  const urls: string[] = [];
  for (const [key, value] of Object.entries(environment)) {
    if (PROXY_ENV_KEYS.has(key.toLowerCase()) && typeof value === "string") urls.push(value);
  }
  return urls;
};

/** Mount fields the planned-key exemption reads; plugin plan views may use plain strings. */
type RedactionMountPlan = {
  readonly type: string;
  readonly target: string;
  readonly readOnly?: boolean;
};

type RedactionServicePlan = Partial<Pick<ServicePlan, "certs">> & {
  readonly provenance?: Readonly<Record<string, unknown>> | undefined;
  readonly mounts?: ReadonlyArray<RedactionMountPlan>;
} & Pick<ServicePlan, "environment" | "extensions" | "connection" | "nonSqlCreds" | "dotenv">;

export type RedactionPlan = Partial<Pick<AppPlan, "committedLiteralDigests" | "events" | "extensions">> & {
  readonly services: Readonly<Record<string, RedactionServicePlan>>;
};

const hasCertificateIntent = (service: RedactionServicePlan): boolean =>
  service.certs !== undefined || service.extensions["@lando/core/certs"] === "custom";

const hasReadOnlyBindAt = (service: RedactionServicePlan, target: string): boolean =>
  service.mounts?.some(
    (mount) => mount.type === "bind" && mount.readOnly === true && mount.target === target,
  ) ?? false;

/**
 * A planned leaf key path is Lando-owned bind intent, not credential bytes. Exempt only the exact
 * canonical path on a service that plans a certificate, or on a cloned service whose parent does,
 * and still mounts that path read-only.
 */
const skipsPlannedCertificateKey = (
  plan: RedactionPlan,
  serviceName: string,
  candidate: Candidate,
): boolean => {
  if (candidate.path.at(-1) !== "LANDO_SERVICE_KEY") return false;
  if (typeof candidate.value !== "string") return false;
  const service = plan.services[serviceName];
  if (service === undefined) return false;
  if (!hasReadOnlyBindAt(service, candidate.value)) return false;
  if (hasCertificateIntent(service)) {
    return candidate.value === serviceLeafCertificatePaths(serviceName).keyPath;
  }
  const parent = clonedServiceParent(service);
  if (parent === undefined) return false;
  const source = plan.services[parent];
  return (
    source !== undefined &&
    hasCertificateIntent(source) &&
    candidate.value === serviceLeafCertificatePaths(parent).keyPath
  );
};

function* sensitiveMap(
  value: unknown,
  path: Candidate["path"],
  recognizes: (key: string) => boolean = isSecretEnvName,
): Generator<Candidate> {
  if (!Predicate.isObject(value)) return;
  for (const [key, leaf] of Object.entries(value)) {
    if (recognizes(key) && Schema.is(EnvironmentValue)(leaf) && !isTokenCountField(key, leaf)) {
      yield { path: [...path, key], value: leaf };
    }
  }
}

/** The single occurrence inventory shared by the planner and the redaction reader. */
export function* sensitivePlanCandidates(plan: RedactionPlan): Generator<Candidate> {
  for (const [name, service] of Object.entries(plan.services)) {
    const path = ["services", name];
    for (const candidate of sensitiveMap(service.environment, [...path, "environment"])) {
      if (skipsPlannedCertificateKey(plan, name, candidate)) continue;
      yield candidate;
    }
    yield* sensitiveMap(service.dotenv?.values, [...path, "dotenv", "values"]);
    yield* sensitiveMap(Reflect.get(service, "labels"), [...path, "labels"]);
    const compose = service.extensions.compose;
    if (Predicate.isObject(compose)) {
      yield* sensitiveMap(compose.labels, [...path, "extensions", "compose", "labels"]);
    }
    if (service.connection !== undefined) {
      yield* sensitiveMap(service.connection.creds, [...path, "connection", "creds"], isSecretStructuralName);
    }
    yield* sensitiveMap(service.nonSqlCreds, [...path, "nonSqlCreds"], isSecretStructuralName);
  }
  const toolingKey = "@lando/core/effective-tooling";
  const tooling = plan.extensions?.[toolingKey];
  if (Predicate.isObject(tooling) && Predicate.isObject(tooling.tasks)) {
    for (const [name, task] of Object.entries(tooling.tasks)) {
      if (!Predicate.isObject(task)) continue;
      const path = ["extensions", toolingKey, "tasks", name];
      yield* sensitiveMap(task.env, [...path, "env"]);
      if (Array.isArray(task.cmds)) {
        for (const [index, step] of task.cmds.entries()) {
          if (Predicate.isObject(step)) yield* sensitiveMap(step.env, [...path, "cmds", index, "env"]);
        }
      }
      if (Predicate.isObject(task.vars)) {
        for (const [name, variable] of Object.entries(task.vars)) {
          if (Predicate.isObject(variable)) yield* sensitiveMap(variable.env, [...path, "vars", name, "env"]);
        }
      }
    }
  }
  for (const [name, steps] of Object.entries(plan.events ?? {})) {
    for (const [index, entry] of steps.entries()) {
      if (typeof entry.step !== "string" && "env" in entry.step) {
        yield* sensitiveMap(entry.step.env, ["events", name, index, "step", "env"]);
      }
    }
  }
}

/** Recompute public identities from current values, never from retained authorizations. */
export const planRedactionValues = (
  plan: RedactionPlan,
): {
  readonly substring: readonly string[];
  readonly wholeToken: readonly string[];
  readonly wholeTokenValues: ReadonlySet<string>;
  readonly publicValues: ReadonlySet<string>;
} => {
  const publicValues = publicValuesForPlan(plan);
  const substring = new Set<string>();
  const wholeToken = new Set<string>();
  const digests = new Set(plan.committedLiteralDigests ?? []);
  const seen = new Set<string>();
  for (const { value } of sensitivePlanCandidates(plan)) {
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    if (isPublicDefaultCredential(value)) publicValues.add(value);
    if (publicValues.has(value) || !isUsableExactRedactionValue(value)) continue;
    if (digests.has(sha256Hex(value))) wholeToken.add(value);
    else substring.add(value);
  }
  for (const service of Object.values(plan.services)) {
    for (const value of collectProxyCredentialValues(collectProxyUrls(service.environment))) {
      if (isPublicDefaultCredential(value) || publicValues.has(value)) continue;
      if (!isUsableExactRedactionValue(value)) continue;
      substring.add(value);
    }
  }
  return {
    substring: [...substring],
    wholeToken: [...wholeToken],
    wholeTokenValues: wholeToken,
    publicValues,
  };
};

const publicValuesForPlan = (plan: RedactionPlan): Set<string> => {
  const publicValues = new Set<string>();
  for (const service of Object.values(plan.services)) {
    for (const value of collectPublicCredentialValues(
      service.environment,
      service.connection?.creds ?? service.nonSqlCreds,
    ))
      publicValues.add(value);
  }
  return publicValues;
};

/** Committed bytes retain whole-token matching under any secret-named key. */
export const classifyLoweredEnvRedaction = (
  env: Readonly<Record<string, string | undefined>> | undefined,
  options?: {
    readonly wholeToken?: ReadonlySet<string>;
    readonly publicValues?: ReadonlySet<string>;
  },
): {
  readonly substring: readonly string[];
  readonly wholeToken: readonly string[];
} => {
  if (env === undefined) return { substring: [], wholeToken: [] };
  const publicValues = new Set(options?.publicValues ?? []);
  for (const value of collectPublicCredentialValues(env)) publicValues.add(value);
  const substring = new Set<string>();
  const wholeToken = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!isSecretEnvName(key) || isTokenCountField(key, value)) continue;
    if (!nonEmpty(value) || !isUsableExactRedactionValue(value)) continue;
    if (isPublicDefaultCredential(value) || publicValues.has(value)) continue;
    if (options?.wholeToken?.has(value)) wholeToken.add(value);
    else substring.add(value);
  }
  for (const value of collectProxyCredentialValues(collectProxyUrls(env))) {
    if (!isUsableExactRedactionValue(value)) continue;
    if (isPublicDefaultCredential(value) || publicValues.has(value)) continue;
    substring.add(value);
  }
  return {
    substring: [...substring],
    wholeToken: [...wholeToken],
  };
};

export interface CredentialLiteralClassification {
  readonly substring: ReadonlySet<string>;
  readonly wholeToken: ReadonlySet<string>;
  readonly publicValues: ReadonlySet<string>;
}

/**
 * The one plan-to-classification step: read the plan's occurrence inventory and tier it, so a
 * caller that selects credentials later never re-derives the classification itself.
 */
export const planCredentialClassification = (plan: RedactionPlan): CredentialLiteralClassification => {
  const values = planRedactionValues(plan);
  return {
    substring: new Set(values.substring),
    wholeToken: values.wholeTokenValues,
    publicValues: values.publicValues,
  };
};

/**
 * Tier authored credential literals for redaction. A committed whole-token digest wins; a
 * substring-classified or default-provenance value never becomes a broad exact-match token.
 * References are skipped: the caller resolves them and registers the results as substrings.
 */
export const classifyCredentialLiterals = (
  classification: CredentialLiteralClassification,
  values: ReadonlyArray<EnvironmentValue>,
): { readonly substring: string[]; readonly wholeToken: string[] } => {
  const substring = new Set<string>();
  const wholeToken = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !isUsableExactRedactionValue(value)) continue;
    if (classification.publicValues.has(value) || isPublicDefaultCredential(value)) continue;
    if (classification.wholeToken.has(value) && !classification.substring.has(value)) wholeToken.add(value);
    else substring.add(value);
  }
  return { substring: [...substring], wholeToken: [...wholeToken] };
};
