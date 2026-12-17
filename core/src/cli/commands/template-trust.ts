import {
  TemplateConsent,
  listTemplateConsents,
  revokeTemplateConsent,
} from "@lando/engine/templates/consent-receipts";
import { CommandInputValidationError, ExecutionCapabilityUnavailableError } from "@lando/sdk/errors";
import { Effect, Predicate, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specFlagsOf, stringFlag } from "../spec/input-coercion";

const Result = Schema.Struct({
  receipts: Schema.Array(TemplateConsent),
  revoked: Schema.optionalKey(Schema.Boolean),
});

export const templateTrustSpec: LandoCommandSpec<typeof Result.Type> = {
  ...builtInMeta("meta:templates:trust"),
  resultSchema: Result,
  run: Effect.fn("TemplateTrust.run")(function* (input: unknown) {
    if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli")
      return yield* new ExecutionCapabilityUnavailableError({
        capability: "native-cli",
        message: "Saved template approvals are available only through the native CLI.",
        remediation: "Run lando templates:trust from the CLI.",
      });
    const id = stringFlag(specFlagsOf(input), "revoke");
    if (id === undefined) return { receipts: yield* listTemplateConsents() };
    if (!Schema.is(TemplateConsent.fields.id)(id)) {
      return yield* new CommandInputValidationError({
        target: "meta:templates:trust",
        kind: "flag",
        field: "revoke",
        reason: "invalid",
        message: "Expected a template approval receipt ID.",
        remediation: "Run lando templates:trust to see receipt IDs.",
      });
    }
    const revoked = yield* revokeTemplateConsent(id);
    return { receipts: yield* listTemplateConsents(), revoked };
  }),
  render: ({ receipts, revoked }) =>
    [
      ...(revoked === undefined ? [] : [revoked ? "Approval revoked." : "Approval was already absent."]),
      ...receipts.map(({ id, runnableDigest }) => `${id}  ${runnableDigest}`),
      ...(receipts.length === 0 ? ["No saved template approvals."] : []),
    ].join("\n"),
};
