import { SERVICE_LEAF_CERTIFICATE_DIR } from "@lando/sdk/certificates";
import type { BoundText, SecretFileSource, ServicePlan } from "@lando/sdk/schema";
import {
  HOST_PROXY_CREDENTIAL_ENV_NAMES,
  isPublicDefaultCredential,
  isSecretEnvName,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";
import type { ContainerSecrets } from "@lando/sdk/services";
import { Redacted } from "effect";
import {
  type SecretFileRedaction,
  boundTextRedaction,
  combined,
  fileText,
  referenceText,
  secretFileRedaction,
} from "./delivered-secrets.ts";
import { classifyLoweredEnvRedaction } from "./plan-values.ts";

/** What plans say about one service's secrets, for the containers they created. */
export interface PlannedSecrets {
  /** Every variable a secret supplies, with the literal parts of each composed value. */
  readonly variables: ReadonlyMap<string, ReadonlyArray<BoundText["parts"]>>;
  readonly files: ReadonlyMap<string, ReadonlyArray<SecretFileSource>>;
}

/** `isReference` finds the references that a plan from before typed ones holds as text. */
export const plannedSecrets = (
  services: ReadonlyArray<Pick<ServicePlan, "environment" | "secretFiles">>,
  isReference: (value: string) => boolean = () => false,
): PlannedSecrets => {
  const variables = new Map<string, ReadonlyArray<BoundText["parts"]>>();
  const files = new Map<string, ReadonlyArray<SecretFileSource>>();
  for (const service of services) {
    for (const [name, value] of Object.entries(service.environment)) {
      const composed = typeof value !== "string" && value._tag === "BoundText" ? [value.parts] : [];
      const secret = typeof value === "string" ? isReference(value) : value._tag !== "RouteText";
      if (secret) variables.set(name, [...(variables.get(name) ?? []), ...composed]);
    }
    for (const { target, source } of service.secretFiles ?? [])
      files.set(target, [...(files.get(target) ?? []), source]);
  }
  return { variables, files };
};

/** A certificate key's path under a secret-named variable is where Lando put the key, not the key. */
const isCertificatePath = (name: string, value: string) =>
  name === "LANDO_SERVICE_KEY" && value.startsWith(`${SERVICE_LEAF_CERTIFICATE_DIR}/`);

/** The variables whose value would be masked only because of their name. The image may have shipped them. */
export const maskedByName = ({
  environment,
  secretVariables,
}: Pick<ContainerSecrets, "environment" | "secretVariables">): ReadonlyArray<string> => {
  const explained = new Set([...secretVariables, ...HOST_PROXY_CREDENTIAL_ENV_NAMES]);
  return Object.entries(environment).flatMap(([name, held]) => {
    const value = Redacted.value(held);
    return isSecretEnvName(name) &&
      !explained.has(name) &&
      !isCertificatePath(name, value) &&
      !isPublicDefaultCredential(value) &&
      isUsableExactRedactionValue(value)
      ? [name]
      : [];
  });
};

/**
 * What to mask of everything one container holds. Its labels name what a secret supplied, and plans add
 * what they know: names for a container from before the labels, and how a value was composed. A literal
 * under a secret-named variable that no plan classifies is masked by its shape, as a file is, unless it is
 * the image's own default.
 */
export const containerRedaction = (
  { environment, secretVariables, imageDefaults, files }: Omit<ContainerSecrets, "containerId" | "service">,
  planned: PlannedSecrets,
  /** Literals a plan already registered, each with the match that plan gives it. */
  plannedLiterals: ReadonlySet<string>,
): SecretFileRedaction => {
  const values = Object.entries(environment).map(([name, value]) => [name, Redacted.value(value)] as const);
  const secret = new Set([
    ...secretVariables,
    ...planned.variables.keys(),
    ...HOST_PROXY_CREDENTIAL_ENV_NAMES,
  ]);
  const shipped = new Set(imageDefaults);
  const literals = classifyLoweredEnvRedaction(
    Object.fromEntries(
      values.filter(
        ([name, value]) => !secret.has(name) && !shipped.has(name) && !isCertificatePath(name, value),
      ),
    ),
    { publicValues: plannedLiterals },
  );
  return combined([
    ...values.flatMap(([name, value]) => {
      if (!secret.has(name)) return [];
      const composed = planned.variables.get(name) ?? [];
      return [
        { substring: [value], wholeToken: [] },
        ...(composed.length === 0
          ? [referenceText(value)]
          : composed.map((parts) => boundTextRedaction(parts, value))),
      ];
    }),
    ...literals.substring.map(fileText),
    ...files.flatMap(({ target, content }) =>
      (planned.files.get(target) ?? [undefined]).map((source) =>
        secretFileRedaction(source, Redacted.value(content)),
      ),
    ),
  ]);
};
