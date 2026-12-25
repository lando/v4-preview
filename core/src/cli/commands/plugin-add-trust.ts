import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import {
  type ConfigError,
  type InteractionCancelledError,
  PluginTrustRequiredError,
} from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import {
  type InteractionError,
  InteractionService,
  type PluginTrustStore as PersistentPluginTrustStore,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import type { PluginAddOptions } from "./plugin-add-options";

const POSTINSTALL_PREVIEW_LIMIT = 160;

export interface TrustDecision {
  readonly trustSource: "flag" | "persistent" | "prompt";
  readonly trustScope: "persistent" | "install-only";
  readonly persistTrust: boolean;
}

type NpmTrustChoice = "cancel" | "once" | "trust";

const trustRequired = (
  plugin: string,
  options: PluginAddOptions,
  reason: PluginTrustRequiredError["reason"],
  gitCommit?: string,
): PluginTrustRequiredError =>
  new PluginTrustRequiredError({
    plugin,
    reason,
    message:
      reason === "declined"
        ? `Plugin ${plugin} was not installed because you declined to trust it as host code.`
        : `Plugin ${plugin} runs as trusted host code, and Lando cannot ask you to trust it without an interactive terminal.`,
    remediation:
      gitCommit !== undefined
        ? `Review ${plugin} at Git commit ${gitCommit}, then repeat the install with --trust. Git approval applies only to this installation.`
        : options.requiredPackage !== undefined
          ? `Review ${plugin}, then retry and approve it, or install it first with \`lando plugin:add ${plugin} --trust\`.`
          : `Review ${plugin}, then re-run \`lando plugin:add ${options.spec} --trust\`, or save trust first with \`lando plugin:trust ${plugin}\`.`,
  });

const formatPostinstallPreview = Effect.fnUntraced(function* (script: string) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const invocation = yield* Effect.serviceOption(CliInvocation);
  const scoped = Option.isSome(invocation) ? { sourceEnv: invocation.value.env } : {};
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", scoped)
    : createStandaloneRedactor("secrets", scoped);
  const collapsed = script.replace(/\s+/gu, " ").trim();
  const safe = escapeDiagnosticText(redactor.redactString(collapsed));
  return safe.length > POSTINSTALL_PREVIEW_LIMIT ? `${safe.slice(0, POSTINSTALL_PREVIEW_LIMIT - 1)}…` : safe;
});

const trustPromptHeader = (
  identity: {
    readonly packageName: string;
    readonly manifestName: string;
    readonly version: string;
    readonly postinstallPreview?: string;
    readonly gitCommit?: string;
  },
  spec: string,
): string => {
  const safeName = escapeDiagnosticText(identity.manifestName);
  const safeVersion = escapeDiagnosticText(identity.version);
  const label = `${safeName}@${safeVersion}`;
  const postinstallNote =
    identity.postinstallPreview === undefined ? "" : ", starting with its postinstall script";
  const postinstallLine =
    identity.postinstallPreview === undefined ? "" : `\nPostinstall script: ${identity.postinstallPreview}`;
  if (identity.gitCommit !== undefined) {
    const safeSpec = escapeDiagnosticText(spec);
    const safeCommit = escapeDiagnosticText(identity.gitCommit);
    return `Trust ${label} as host code?\nPlugin ${label} from ${safeSpec} at ${safeCommit} will run as TRUSTED HOST CODE on every Lando command until removed${postinstallNote}.${postinstallLine}`;
  }
  return `Trust ${label} as host code?\nThis plugin will run as TRUSTED HOST CODE on every Lando command until removed${postinstallNote}.${postinstallLine}`;
};

const canPromptInteractively = Effect.fnUntraced(function* (options: PluginAddOptions) {
  if (options.nonInteractive === true) return undefined;
  const interactionService = yield* Effect.serviceOption(InteractionService);
  if (Option.isNone(interactionService) || !(yield* interactionService.value.isInteractive)) return undefined;
  return interactionService.value;
});

/** Fail fast before hitting the npm registry when a non-interactive caller has no trust grant. */
export const preflightNpmTrust = Effect.fn("PluginAdd.preflightNpmTrust")(function* (
  packageName: string,
  options: PluginAddOptions,
  persistentStore?: typeof PersistentPluginTrustStore.Service,
): Effect.fn.Return<void, PluginTrustRequiredError | ConfigError> {
  if (options.requiredPackage !== undefined || options.trust === true) return;
  if (persistentStore !== undefined && (yield* persistentStore.isPluginTrusted(packageName))) return;
  if ((yield* canPromptInteractively(options)) !== undefined) return;
  return yield* Effect.fail(trustRequired(packageName, options, "non-interactive"));
});

const mapPromptError = (trustName: string, options: PluginAddOptions, gitCommit: string | undefined) =>
  Effect.catch(
    (error: InteractionError): Effect.Effect<never, InteractionCancelledError | PluginTrustRequiredError> => {
      switch (error._tag) {
        case "InteractionCancelledError":
          return Effect.fail(error);
        case "InteractionRequiredError":
        case "InteractionUnavailableError":
          return Effect.fail(trustRequired(trustName, options, "non-interactive", gitCommit));
        case "PromptValidationError":
          return Effect.fail(trustRequired(trustName, options, "declined", gitCommit));
        default:
          return error satisfies never;
      }
    },
  );

/**
 * Authorize a staged plugin before running lifecycle scripts or publishing.
 * Never mutates persistent trust on disk; callers persist trust only after installation commits.
 */
export const ensureTrust = Effect.fn("PluginAdd.ensureTrust")(function* (
  identity: {
    readonly packageName: string;
    readonly manifestName: string;
    readonly version: string;
    readonly postinstallScript?: string;
    readonly gitCommit?: string;
  },
  options: PluginAddOptions,
  persistentStore?: typeof PersistentPluginTrustStore.Service,
): Effect.fn.Return<TrustDecision, PluginTrustRequiredError | ConfigError | InteractionCancelledError> {
  const trustName = identity.packageName;
  const { gitCommit } = identity;
  const isStandaloneNpm = options.requiredPackage === undefined && gitCommit === undefined;

  if (
    isStandaloneNpm &&
    persistentStore !== undefined &&
    (yield* persistentStore.isPluginTrusted(trustName))
  ) {
    return { trustSource: "persistent", trustScope: "persistent", persistTrust: false };
  }
  if (options.requiredPackage === undefined && options.trust === true) {
    if (gitCommit !== undefined) {
      return { trustSource: "flag", trustScope: "install-only", persistTrust: false };
    }
    const canPersist = persistentStore !== undefined;
    return {
      trustSource: "flag",
      trustScope: canPersist ? "persistent" : "install-only",
      persistTrust: canPersist,
    };
  }

  const interaction = yield* canPromptInteractively(options);
  if (interaction === undefined) {
    return yield* Effect.fail(trustRequired(trustName, options, "non-interactive", gitCommit));
  }

  const postinstallPreview =
    identity.postinstallScript === undefined
      ? undefined
      : yield* formatPostinstallPreview(identity.postinstallScript);
  const header = trustPromptHeader(
    {
      packageName: identity.packageName,
      manifestName: identity.manifestName,
      version: identity.version,
      ...(postinstallPreview === undefined ? {} : { postinstallPreview }),
      ...(gitCommit === undefined ? {} : { gitCommit }),
    },
    options.spec,
  );

  if (isStandaloneNpm) {
    const canPersist = persistentStore !== undefined;
    const choice = yield* Effect.scoped(
      interaction.select<NpmTrustChoice>({
        name: "trust",
        message: header,
        default: "cancel",
        choices: [
          { value: "cancel", label: "Cancel" },
          { value: "once", label: "Install this version only" },
          ...(canPersist
            ? [{ value: "trust" as const, label: `Install and trust ${trustName} for future updates` }]
            : []),
        ],
      }),
    ).pipe(mapPromptError(trustName, options, undefined));
    if (choice === "cancel") return yield* Effect.fail(trustRequired(trustName, options, "declined"));
    return choice === "trust"
      ? { trustSource: "prompt", trustScope: "persistent", persistTrust: true }
      : { trustSource: "prompt", trustScope: "install-only", persistTrust: false };
  }

  const question = gitCommit !== undefined ? "Trust this installation only?" : "Install this plugin now?";
  const ok = yield* Effect.scoped(
    interaction.confirm({
      name: "trust",
      message: `${header}\n${question}`,
      default: false,
    }),
  ).pipe(mapPromptError(trustName, options, gitCommit));
  if (!ok) return yield* Effect.fail(trustRequired(trustName, options, "declined", gitCommit));
  return { trustSource: "prompt", trustScope: "install-only", persistTrust: false };
});
