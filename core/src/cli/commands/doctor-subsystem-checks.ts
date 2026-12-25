import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Result, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";

import { redactString } from "../redact";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding, DoctorRecovery, DoctorSolution } from "./doctor-contract";
import { DoctorSeverity } from "./doctor-contract";
import { resolveSecretsRedactor } from "./secrets-redactor";

/**
 * A `lando doctor` subsystem failure mapped to a tagged diagnostic that carries
 * the diagnostic `severity` and `solution`. This wraps a subsystem's tagged
 * failure (e.g. `ProxyError`, `CaError`) without modifying the
 * compatibility-locked SDK error classes.
 */
export class DoctorSubsystemFailure extends Schema.TaggedError<DoctorSubsystemFailure>()(
  "DoctorSubsystemFailure",
  {
    subsystem: Schema.String,
    severity: DoctorSeverity,
    solution: Schema.Struct({
      kind: Schema.Literals(["automatic", "manual"]),
      description: Schema.String,
      command: Schema.optionalKey(Schema.String),
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

/**
 * Service identities that indicate the subsystem is not wired to a real
 * implementation (fallback/disabled stubs).
 */
const NOT_READY_SUBSYSTEM_IDS: ReadonlySet<string> = new Set(["unavailable", "disabled"]);

export const isReadySubsystemId = (serviceId: string): boolean => !NOT_READY_SUBSYSTEM_IDS.has(serviceId);

const manualSetupSolution = (
  description: string,
  command: string | null = "lando setup",
): DoctorSolution => ({
  kind: "manual",
  description,
  ...(command === null ? {} : { command }),
});

const automaticFixSolution = (description: string): DoctorSolution => ({
  kind: "automatic",
  description,
  command: "lando doctor --fix",
});

export interface SubsystemSpec {
  readonly name: string;
  readonly recovery: DoctorRecovery;
  /**
   * Remediation shown for `manual` subsystems and as the fallback when an
   * `automatic` recovery attempt fails.
   */
  readonly manualRemediation: string;
  /**
   * Command shown for manual remediation (defaults to "lando setup"; null omits it).
   */
  readonly manualCommand?: string | null;
  /**
   * Remediation advertised for a degraded `automatic` subsystem in read-only
   * mode (before `--fix` is run).
   */
  readonly automaticRemediation?: string;
}

export const PROXY_SPEC: SubsystemSpec = {
  name: "router",
  recovery: "automatic",
  automaticRemediation:
    "The HTTPS router is not running. Run `lando doctor --fix` to re-provision Traefik routing through the global app.",
  manualRemediation:
    "The HTTPS router is not running. Run `lando setup` to provision and start the global app with Traefik.",
};

export const CERTS_SPEC: SubsystemSpec = {
  name: "certs",
  recovery: "manual",
  manualRemediation:
    "The local certificate authority is not installed. Run `lando setup` to install and trust the dev CA.",
};

export const SSH_SPEC: SubsystemSpec = {
  name: "ssh",
  recovery: "automatic",
  automaticRemediation:
    "SSH agent forwarding is degraded. In managed mode, run `lando doctor --fix` or `lando setup`. In host mode, start your agent and set sshAgent.socket or SSH_AUTH_SOCK.",
  manualRemediation:
    "SSH agent forwarding is degraded. Run `lando setup` for managed mode, or start your host agent and set sshAgent.socket or SSH_AUTH_SOCK for host mode.",
};

export const HEALTHCHECK_SPEC: SubsystemSpec = {
  name: "healthcheck",
  recovery: "manual",
  manualRemediation:
    "The healthcheck engine is not ready. Run `lando setup` to provision the runtime provider it depends on.",
};

export const SCANNER_SPEC: SubsystemSpec = {
  name: "scanner",
  recovery: "manual",
  manualRemediation:
    "The endpoint scanner is not ready. Run `lando setup` to provision the runtime provider it depends on.",
};

export const HOST_DNS_SPEC: SubsystemSpec = {
  name: "host-dns",
  recovery: "manual",
  manualCommand: null,
  manualRemediation:
    "Add a local DNS rule (dnsmasq or your OS resolver) that resolves *.<router.defaultDomain> to 127.0.0.1. The default lndo.site relies on public DNS, which fails offline or behind a resolver that drops loopback answers (DNS-rebinding protection).",
};

const SUBSYSTEM_SPECS: ReadonlyArray<SubsystemSpec> = [
  PROXY_SPEC,
  CERTS_SPEC,
  SSH_SPEC,
  HEALTHCHECK_SPEC,
  SCANNER_SPEC,
  HOST_DNS_SPEC,
];

const SPEC_BY_NAME: ReadonlyMap<string, SubsystemSpec> = new Map(
  SUBSYSTEM_SPECS.map((spec) => [spec.name, spec] as const),
);

const degradedSolution = (spec: SubsystemSpec): DoctorSolution => {
  return spec.recovery === "automatic" && spec.automaticRemediation !== undefined
    ? automaticFixSolution(spec.automaticRemediation)
    : manualSetupSolution(spec.manualRemediation, spec.manualCommand);
};

export const classifySubsystemFailure = (
  subsystem: string,
  _serviceId: string,
  cause?: unknown,
): DoctorSubsystemFailure | undefined => {
  const spec = SPEC_BY_NAME.get(subsystem);
  if (spec === undefined) return undefined;
  const solution = degradedSolution(spec);
  return new DoctorSubsystemFailure({
    subsystem,
    severity: "warn",
    solution,
    remediation: solution.description,
    ...(cause === undefined ? {} : { cause }),
  });
};

export const subsystemFailureDiagnostic = (
  subsystem: string,
  serviceId: string,
  cause?: unknown,
): DoctorSubsystemFailure => {
  const diagnostic = classifySubsystemFailure(subsystem, serviceId, cause);
  if (diagnostic !== undefined) return diagnostic;
  const solution = manualSetupSolution(
    `The ${subsystem} subsystem is not available. Run \`lando setup\` to provision it.`,
  );
  return new DoctorSubsystemFailure({
    subsystem,
    severity: "warn",
    solution,
    remediation: solution.description,
    ...(cause === undefined ? {} : { cause }),
  });
};

const errorMessage = (cause: unknown, redactor: Redactor): string => {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = cause.message;
    if (typeof message === "string" && message.length > 0) return redactString(message, redactor);
  }
  return redactString(String(cause), redactor);
};

export const passCheck = (spec: SubsystemSpec, context: DoctorFinding["context"]): DoctorFinding =>
  passCheckNamed({ name: spec.name, recovery: spec.recovery, context });

const withoutPreFixState = (context: DoctorFinding["context"]): DoctorFinding["context"] =>
  Object.fromEntries(Object.entries(context).filter(([key]) => key !== "state"));

export const buildDegradedCheck = Effect.fnUntraced(function* (
  spec: SubsystemSpec,
  baseContext: DoctorFinding["context"],
  fix: boolean,
  runSetup?: () => Effect.Effect<void, unknown>,
  cause?: unknown,
  refreshContext?: () => Effect.Effect<DoctorFinding["context"], never>,
): Effect.fn.Return<DoctorFinding, never> {
  const { redactor } = yield* resolveSecretsRedactor({ sourceEnv: (yield* CliInvocation).env });
  const serviceId = typeof baseContext.subsystemId === "string" ? baseContext.subsystemId : "unknown";

  if (fix && spec.recovery === "automatic" && runSetup !== undefined) {
    const fixCommand = `${spec.name}.setup`;
    const result = yield* Effect.result(runSetup());
    if (Result.isSuccess(result)) {
      const liveContext = refreshContext === undefined ? {} : yield* refreshContext();
      return passCheck(spec, {
        ...withoutPreFixState(baseContext),
        ...(baseContext.ready === "false" ? { ready: "true" } : {}),
        ...liveContext,
        fixOutcome: "recovered",
        fixCommand,
        fixExitCode: "0",
      });
    }
    return warnCheck({
      name: spec.name,
      recovery: spec.recovery,
      context: {
        ...baseContext,
        fixOutcome: "failed",
        fixCommand,
        fixExitCode: "1",
        fixError: errorMessage(result.failure, redactor),
      },
      solutions: [manualSetupSolution(spec.manualRemediation, spec.manualCommand)],
    });
  }

  if (fix) {
    return warnCheck({
      name: spec.name,
      recovery: spec.recovery,
      context: { ...baseContext, fixOutcome: "skipped-manual" },
      solutions: [manualSetupSolution(spec.manualRemediation, spec.manualCommand)],
    });
  }

  const diagnostic =
    cause === undefined ? undefined : subsystemFailureDiagnostic(spec.name, serviceId, cause);
  return warnCheck({
    name: spec.name,
    recovery: spec.recovery,
    context: baseContext,
    solutions: [diagnostic?.solution ?? degradedSolution(spec)],
  });
});
