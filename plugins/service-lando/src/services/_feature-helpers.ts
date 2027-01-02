import { ServiceFeatureError, ServiceTypeError } from "@lando/sdk/errors";
import type {
  EndpointDeclaration,
  Environment,
  EnvironmentValue,
  HealthcheckPlan,
  ServiceFeatureValidationResult,
  ValidationIssue,
  ValidationIssuePath,
} from "@lando/sdk/schema";
import type {
  ServiceEndpointContext,
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceImageIdentity,
} from "@lando/sdk/services";
import { Effect } from "effect";

export interface ServiceConfigIssueOptions {
  readonly suggestion?: string;
  /** App-root-relative project file whose content produced the issue. */
  readonly projectFile?: string;
  /** Location of the offending value within {@link projectFile}. */
  readonly projectFileSourcePath?: ReadonlyArray<string | number>;
  /** Stable cause id within the reporting lint rule. */
  readonly reason?: string;
}

export class ServiceConfigIssue extends Error {
  readonly suggestion: string | undefined;
  readonly projectFile: string | undefined;
  readonly projectFileSourcePath: ReadonlyArray<string | number> | undefined;
  readonly reason: string | undefined;

  constructor(
    readonly path: ValidationIssuePath,
    message: string,
    options: string | ServiceConfigIssueOptions = {},
  ) {
    super(message);
    const resolved = typeof options === "string" ? { suggestion: options } : options;
    this.suggestion = resolved.suggestion;
    this.projectFile = resolved.projectFile;
    this.projectFileSourcePath = resolved.projectFileSourcePath;
    this.reason = resolved.reason;
    this.name = "ServiceConfigIssue";
  }
}

/** Several independent config issues reported together; the first one leads the message. */
export class ServiceConfigIssues extends Error {
  constructor(readonly issues: readonly [ServiceConfigIssue, ...ServiceConfigIssue[]]) {
    super(issues[0].message);
    this.name = "ServiceConfigIssues";
  }
}

const projectFileIssueSource = (cause: ServiceConfigIssue): Pick<ValidationIssue, "source"> =>
  cause.projectFile === undefined
    ? {}
    : {
        source: {
          layer: "project-file",
          file: cause.projectFile,
          path: [...(cause.projectFileSourcePath ?? [])],
        },
      };

const configIssues = (cause: unknown): ReadonlyArray<ServiceConfigIssue> =>
  cause instanceof ServiceConfigIssues ? cause.issues : cause instanceof ServiceConfigIssue ? [cause] : [];

const validationIssue = (cause: ServiceConfigIssue): ValidationIssue => ({
  path: cause.path,
  message: cause.message,
  ...(cause.suggestion ? { suggestion: cause.suggestion } : {}),
  ...(cause.reason === undefined ? {} : { reason: cause.reason }),
  ...projectFileIssueSource(cause),
});

/** Issues and the leading remediation a config-issue cause carries, if it is one. */
const issueFields = (cause: unknown, fallbackRemediation: string) => {
  const issues = configIssues(cause);
  return {
    ...(issues.length === 0 ? {} : { issues: issues.map(validationIssue) }),
    remediation: issues[0]?.suggestion || fallbackRemediation,
  };
};

export const featureError = (feature: string, cause: unknown, fallback: string, service?: string) =>
  new ServiceFeatureError({
    feature,
    ...(service === undefined ? {} : { service }),
    message: cause instanceof Error ? cause.message : fallback,
    cause,
    ...issueFields(cause, `Correct the ${feature} feature configuration in the Landofile, then re-run.`),
  });

export type ServiceConfigWarning = NonNullable<ServiceFeatureValidationResult["warnings"]>[number];

export const serviceFeatureValidateEffective =
  (
    featureId: string,
    validate: (ctx: ServiceEndpointContext) => ServiceFeatureValidationResult,
  ): NonNullable<ServiceFeatureDefinition["validateEffective"]> =>
  (ctx) =>
    Effect.try({
      try: () => validate(ctx),
      catch: (cause) => {
        if (configIssues(cause).length === 0) throw cause;
        return featureError(featureId, cause, "Effective service validation failed.");
      },
    });

export const serviceFeatureDeclareEndpoints =
  (
    featureId: string,
    declare: (ctx: ServiceEndpointContext) => readonly (typeof EndpointDeclaration.Encoded)[],
  ): NonNullable<ServiceFeatureDefinition["declareEndpoints"]> =>
  (ctx) =>
    Effect.try({
      try: () => declare(ctx),
      catch: (cause) => {
        if (configIssues(cause).length === 0) throw cause;
        return featureError(featureId, cause, "Endpoint declaration failed.");
      },
    });

export const serviceFeatureApply =
  (
    featureId: string,
    fallbackMessage: string,
    apply: (ctx: ServiceFeatureContext) => void,
  ): ServiceFeatureDefinition["apply"] =>
  (ctx) =>
    Effect.try({
      try: () => apply(ctx),
      catch: (cause) => featureError(featureId, cause, fallbackMessage),
    });

export const serviceTypeResolve = <A>(
  serviceType: string,
  fallbackMessage: string,
  resolve: () => A,
): Effect.Effect<A, ServiceTypeError> =>
  Effect.try({
    try: resolve,
    catch: (cause) =>
      new ServiceTypeError({
        message: cause instanceof Error ? cause.message : fallbackMessage,
        serviceType,
        cause,
        ...issueFields(
          cause,
          `Correct the ${serviceType} service configuration in the Landofile (see the reported field path), then re-run.`,
        ),
      }),
  });

export const addEnvRecord = (ctx: ServiceFeatureContext, env: Environment): void => {
  for (const [key, value] of Object.entries(env)) ctx.addEnv(key, value);
};

export const literalEnvironmentValue = (value: EnvironmentValue, path: ValidationIssuePath): string => {
  if (typeof value !== "string") {
    throw new ServiceConfigIssue(
      path,
      "This setting requires literal text at plan time.",
      "Use a literal value rather than a secret binding.",
    );
  }
  return value;
};

export const commandHealthcheck = (
  command: NonNullable<HealthcheckPlan["command"]>,
  startPeriodSeconds: number,
  timing: Partial<Pick<HealthcheckPlan, "intervalSeconds" | "timeoutSeconds" | "retries">> = {},
): HealthcheckPlan => ({
  kind: "command",
  command,
  intervalSeconds: timing.intervalSeconds ?? 10,
  timeoutSeconds: timing.timeoutSeconds ?? 5,
  retries: timing.retries ?? 5,
  startPeriodSeconds,
});

export const rootIdentity = (extraHomes: ServiceImageIdentity["homes"] = {}): ServiceImageIdentity => ({
  defaultUser: "root",
  homes: { root: "/root", ...extraHomes },
});
