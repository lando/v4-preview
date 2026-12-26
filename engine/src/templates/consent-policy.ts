import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { TemplateConsentVia } from "@lando/sdk/schema";
import { Schema } from "effect";

export const templateRunnableDigest = (template: unknown): string => sha256Hex(canonicalJson(template));

const BuiltinTemplateCommand = Schema.Literals([
  "app:start",
  "app:stop",
  "app:restart",
  "app:rebuild",
  "app:open",
  "app:pull",
  "app:agent:skills:install",
  "app:destroy",
]);

const TemplateStepSummary = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["files", "lando", "gitInit", "message"]) }),
  Schema.Struct({ kind: Schema.Literal("template"), locator: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("run"),
    environment: Schema.String,
    invocation: Schema.Struct({ kind: Schema.Literals(["command", "script"]), display: Schema.String }),
  }),
  Schema.Struct({ kind: Schema.Literal("exec"), service: Schema.String, command: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("task"),
    name: Schema.String,
    arguments: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("uses"),
    plugin: Schema.String,
    step: Schema.String,
    description: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    arguments: Schema.Array(Schema.String),
    command: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("builtin"), id: BuiltinTemplateCommand }),
      Schema.Struct({ kind: Schema.Literal("plugin"), plugin: Schema.String, id: Schema.String }),
    ]),
  }),
]);

const TemplateConsentScope = Schema.Struct({
  source: Schema.Struct({
    // Resolved origins of the root and composed runnable sources. Reviewed sources count as remote.
    provenance: Schema.NonEmptyArray(
      Schema.Literals(["bundled", "local", "trusted-plugin", "untrusted-plugin", "remote"]),
    ),
    locator: Schema.String,
    revision: Schema.optionalKey(Schema.String),
    runnableDigest: Schema.String,
  }),
  target: Schema.Struct({
    canonicalDestination: Schema.String,
    mode: Schema.Literals(["new", "add"]),
    occupancy: Schema.Literals(["missing-or-empty", "populated"]),
  }),
  authority: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("resolved"), fingerprint: Schema.NonEmptyString }),
    Schema.Struct({ kind: Schema.Literal("unresolved") }),
  ]),
  actions: Schema.Struct({
    steps: Schema.Array(TemplateStepSummary),
    environments: Schema.Array(
      Schema.Struct({ name: Schema.String, serviceType: Schema.String, sshAgent: Schema.Boolean }),
    ),
    hostExposures: Schema.Array(Schema.String),
  }),
});

/**
 * The planner fingerprints canonical authorization facts for all resolved actions, including nested
 * actions, effective arguments and host exposures. Display wording and secret values stay out of it.
 * Use unresolved when the available facts cannot identify the authority that would be exercised.
 */
export type TemplateConsentScope = typeof TemplateConsentScope.Type;

// Project known fields, including when a caller passes a structurally compatible object with extra data.
const snapshotConsentScope = Schema.decodeUnknownSync(TemplateConsentScope);

export type TemplateTrustReason =
  | "existing-project"
  | "app-step"
  | "ssh-agent"
  | "plugin-code"
  | "privileged-command"
  | "host-exposure";

export type TemplateConsentBinding = Pick<TemplateConsentScope, "source" | "target"> & {
  readonly actionFingerprint: string;
  readonly hostExposures: readonly string[];
};

type TemplateConsentRequest =
  | { readonly kind: "yes" | "trust" }
  | {
      readonly kind: "review";
      readonly accepted: boolean;
      readonly remember: boolean;
      readonly binding: TemplateConsentBinding;
    };

interface TemplateConsentOptions {
  readonly canPrompt?: boolean;
  readonly request?: TemplateConsentRequest;
  /** Core matched a saved source-trust receipt for this exact admitted source evidence. */
  readonly hasFilesOnlyReceipt?: boolean;
  /** Previously granted full consent scopes supplied by a trusted caller. */
  readonly stored?: readonly TemplateConsentBinding[];
}

export type TemplateConsentDecision = { readonly trustReasons: readonly TemplateTrustReason[] } & (
  | {
      readonly kind: "allow";
      readonly via: Extract<TemplateConsentVia, "exempt" | "stored" | "yes" | "trust-once" | "review">;
    }
  | {
      readonly kind: "allow";
      readonly via: Extract<TemplateConsentVia, "trust">;
      readonly grant: TemplateConsentBinding;
    }
  | {
      readonly kind: "prompt";
      readonly defaultAnswer: false;
      readonly binding: TemplateConsentBinding;
      readonly actions: TemplateConsentScope["actions"];
    }
  | {
      readonly kind: "deny";
      readonly reason:
        | "consent-required"
        | "trust-required"
        | "declined"
        | "review-changed"
        | "authority-unresolved";
    }
);

const verifiedConsent = new WeakMap<TemplateConsentDecision, TemplateConsentBinding>();

const acceptedConsent = (
  decision: Extract<TemplateConsentDecision, { readonly kind: "allow" }>,
  binding: TemplateConsentBinding,
): TemplateConsentDecision => {
  verifiedConsent.set(decision, structuredClone(binding));
  return decision;
};

/** Only a live affirmative decision from this policy can transfer scoped host exposure. */
export function templateConsentCovers(
  decision: TemplateConsentDecision,
  scope: TemplateConsentScope,
): boolean {
  const verified = verifiedConsent.get(decision);
  if (verified === undefined) return false;
  const expected = snapshotConsentScope(scope);
  return (
    expected.authority.kind === "resolved" &&
    Bun.deepEquals(
      verified,
      {
        source: expected.source,
        target: expected.target,
        actionFingerprint: expected.authority.fingerprint,
        hostExposures: expected.actions.hostExposures,
      },
      true,
    )
  );
}

function templateTrustReasons({ target, actions }: TemplateConsentScope): TemplateTrustReason[] {
  const reasons: TemplateTrustReason[] = [];
  if (target.mode === "add" || target.occupancy === "populated") reasons.push("existing-project");
  if (actions.steps.some((step) => step.kind === "exec" || step.kind === "task")) reasons.push("app-step");
  if (actions.environments.some((environment) => environment.sshAgent)) reasons.push("ssh-agent");
  if (
    actions.steps.some(
      (step) => step.kind === "uses" || (step.kind === "command" && step.command.kind === "plugin"),
    )
  ) {
    reasons.push("plugin-code");
  }
  if (
    actions.steps.some(
      (step) =>
        step.kind === "command" && (step.command.id === "app:destroy" || step.command.id === "app:pull"),
    )
  ) {
    reasons.push("privileged-command");
  }
  if (actions.hostExposures.length > 0) reasons.push("host-exposure");
  return reasons;
}

/** Decide template consent only. Downstream command and project authorization are separate gates. */
export function decideTemplateConsent(
  summary: TemplateConsentScope,
  { canPrompt = false, request, stored = [], hasFilesOnlyReceipt }: TemplateConsentOptions = {},
): TemplateConsentDecision {
  const scope = snapshotConsentScope(summary);
  const trustReasons = templateTrustReasons(scope);
  if (scope.authority.kind === "unresolved") {
    if (request?.kind === "trust") return { kind: "allow", via: "trust-once", trustReasons };
    return { kind: "deny", reason: "authority-unresolved", trustReasons };
  }
  // Keep revision in the binding until canonical source identity and complete runnable dependency
  // digests are verified. Reusing consent across README-only revisions is a future decision.
  const binding: TemplateConsentBinding = {
    source: scope.source,
    target: scope.target,
    actionFingerprint: scope.authority.fingerprint,
    hostExposures: scope.actions.hostExposures,
  };
  if (request?.kind === "review") {
    if (!Bun.deepEquals(request.binding, binding, true))
      return { kind: "deny", reason: "review-changed", trustReasons };
    if (!request.accepted) return { kind: "deny", reason: "declined", trustReasons };
    return request.remember
      ? acceptedConsent({ kind: "allow", via: "trust", grant: binding, trustReasons }, binding)
      : acceptedConsent({ kind: "allow", via: "review", trustReasons }, binding);
  }

  // Source exemptions cover the template itself. Authored host exposure still needs explicit consent.
  if (
    scope.source.provenance.every(
      (source) => source === "bundled" || source === "local" || source === "trusted-plugin",
    ) &&
    scope.actions.hostExposures.length === 0
  ) {
    return { kind: "allow", via: "exempt", trustReasons };
  }
  if (
    hasFilesOnlyReceipt === true &&
    trustReasons.length === 0 &&
    binding.hostExposures.length === 0 &&
    scope.actions.environments.length === 0 &&
    scope.actions.steps.every(({ kind }) => kind === "files")
  ) {
    return { kind: "allow", via: "stored", trustReasons };
  }
  if (stored.some((grant) => Bun.deepEquals(grant, binding, true))) {
    return acceptedConsent({ kind: "allow", via: "stored", trustReasons }, binding);
  }
  if (request?.kind === "trust")
    return acceptedConsent({ kind: "allow", via: "trust", grant: binding, trustReasons }, binding);
  if (request?.kind === "yes" && trustReasons.length === 0)
    return { kind: "allow", via: "yes", trustReasons };
  if (canPrompt)
    return { kind: "prompt", defaultAnswer: false, binding, actions: scope.actions, trustReasons };
  return {
    kind: "deny",
    reason: trustReasons.length > 0 ? "trust-required" : "consent-required",
    trustReasons,
  };
}
