import { expect, test } from "bun:test";
import { buildCommandResultEnvelope, identityRedactor } from "@lando/sdk/command-result";
import { PluginLinkConflictError, PluginOperationError, PluginUnlinkNotLinkedError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";

test.each([
  "unsafe-destination",
  "version-exists",
  "manifest-changed",
  "linked-conflict",
  "update-stale",
  "trust-revoked",
  "git-approval-required",
  "referenced-by-app",
  "lock",
  "io",
] as const)("projects PluginOperationError reason %s into command envelopes", (reason) => {
  const error = new PluginOperationError({
    message: `Refused plugin operation (${reason}).`,
    commandId: "meta:plugin:add",
    pluginName: "@acme/plugin-example",
    reason,
    remediation: "Inspect the plugin state and retry.",
  });
  const envelope = Effect.runSync(
    buildCommandResultEnvelope({
      command: "meta:plugin:add",
      resultSchema: Schema.Unknown,
      outcome: { _tag: "failure", error, additionalErrors: [] },
      redactor: identityRedactor,
    }),
  );
  expect(Schema.is(PluginOperationError)(error)).toBe(true);
  expect(envelope).toMatchObject({
    ok: false,
    error: {
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      pluginName: "@acme/plugin-example",
      reason,
    },
  });
});

test("projects PluginLinkConflictError and PluginUnlinkNotLinkedError from the SDK catalog", () => {
  const conflict = new PluginLinkConflictError({
    message: "Plugin already installed.",
    commandId: "meta:plugin:link",
    pluginName: "@acme/plugin-example",
    existingPath: "/plugins/@acme/plugin-example/1.0.0",
    remediation: "Remove the installed plugin before linking.",
  });
  const notLinked = new PluginUnlinkNotLinkedError({
    message: "Plugin is not linked.",
    commandId: "meta:plugin:unlink",
    pluginName: "@acme/plugin-example",
    remediation: "Use `lando plugin:remove` to remove an installed plugin.",
  });
  expect(Schema.is(PluginLinkConflictError)(conflict)).toBe(true);
  expect(Schema.is(PluginUnlinkNotLinkedError)(notLinked)).toBe(true);
});
