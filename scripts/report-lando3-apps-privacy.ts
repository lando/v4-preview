import { Lando3UnsupportedRecipeError, LandofileValidationError } from "@lando/sdk/errors";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";

// The following segment is an authored identifier, not a configuration key.
const namedEntries = new Set([
  "additional_contexts",
  "args",
  "build",
  "commandAliases",
  "configFiles",
  "configs",
  "credentials",
  "depends_on",
  "env",
  "environment",
  "flags",
  "globals",
  "labels",
  "networks",
  "options",
  "plugins",
  "positionals",
  "proxy",
  "secrets",
  "services",
  "storage",
  "tasks",
  "tooling",
  "volumes",
  "xdebugConfig",
]);
const opaqueValues = new Set(["additional_contexts", "env", "environment", "globals", "labels", "plugins"]);

export function publicKey(path: readonly (string | number)[]): string {
  const parts: string[] = [];
  let parent: string | undefined;
  let commandList = false;
  let insideOpaqueValue = false;
  for (const key of path) {
    if (typeof key === "number") {
      parts.push("<index>");
      commandList = parent === "cmd";
      parent = undefined;
    } else if (insideOpaqueValue) {
      parts.push("<key>");
    } else if (commandList || (parent !== undefined && (namedEntries.has(parent) || parent === "events"))) {
      parts.push("<name>");
      commandList = false;
      insideOpaqueValue = parent !== undefined && opaqueValues.has(parent);
      parent = key;
    } else {
      parts.push(/^[a-zA-Z_][a-zA-Z_0-9-]{0,63}$/u.test(key) ? key : "<key>");
      parent = key;
    }
  }
  return parts.join(".") || "<root>";
}

// Project data can occur anywhere in translator prose. Match known templates
// but construct labels from constants, never from captured text or exceptions.
const messageGroups: readonly (readonly [RegExp, string])[] = [
  [/^Lando 4 recipe .* generated this layer/u, "Generated a Lando 4 recipe layer"],
  [/^Lando 3 passed every argument and flag/u, "Enabled tooling wrapper to forward arguments and flags"],
  [
    /^Per-app Lando 3 plugin (?:pins|directories) have no Lando 4 target/u,
    "Dropped per-app plugin configuration",
  ],
  [/^Compose file path moved to includes with kind compose/u, "Moved a Compose path to a Compose include"],
  [
    /^Split single-line .* into arguments as Lando 3 did/u,
    "Split a command into arguments to run without a shell",
  ],
  [/^Split scalar Compose .* into arguments/u, "Split a Compose command into arguments"],
  [/^Converted this Compose field to /u, "Converted a Compose field"],
  [/^This setting was rewritten to Lando 4 authoring fields/u, "Rewrote to Lando 4 authoring fields"],
  [/^No .* version was set, so Lando 3 used .*; pinned /u, "Pinned the Lando 3 default service version"],
  [
    /^No .* version was set, so Lando 3 used .*does not ship it/u,
    "Default service version not shipped; Lando 4 chooses",
  ],
  [
    /^No .* version was set, so Lando 3 used .*which Lando 4 does not ship/u,
    "Default service version not shipped",
  ],
  [/^Lando 4 ships .*tracks the newest/u, "Narrowed service version to a shipped release line"],
  [
    /^No .* version was set, so Lando 3 used .*this converted to /u,
    "Replaced the Lando 3 default with a shipped release line",
  ],
  [/^.* version .* is not available in Lando 4\.$/u, "Requested service version not shipped"],
  [/^Service type .* is not in the Lando 4 catalog\.$/u, "Service type not in the Lando 4 catalog"],
  [
    /^Service type .* uses a Compose fallback with its explicit image\.$/u,
    "Used Compose fallback with explicit image",
  ],
  [/^Service .* has no image to convert\.$/u, "Service has no image to convert"],
  [/^.*can't switch the app from the .* recipe to /u, "Recipe switch would replace a live variant"],
  [/^.* is not a supported value for the Lando 4 .* recipe option /u, "Recipe option value not supported"],
  [/^.* has no option on the Lando 4 .* recipe/u, "No matching Lando 4 recipe option"],
  [
    /^.* is not a Lando 3 key and was ignored by Lando 3 as well\.$/u,
    "Unknown key was ignored by Lando 3 too",
  ],
  [/^Set portless route endpoints to port /u, "Set an explicit endpoint for a portless route"],
  [
    /^Lando 3 published container port .* for SSL\./u,
    "Legacy SSL publication needs an HTTPS route or listener",
  ],
  [/^Rewrote portforward as a ports publication\.$/u, "Rewrote port forwarding as a port publication"],
  [
    /^.* became a load\(\) expression with the .* decoder/u,
    "Rewrote tagged file reference as a load expression",
  ],
  [/^This is runtime state Lando 3 computes each run/u, "Dropped Lando 3 runtime state"],
  [/^This Lando 3 global setting is not imported/u, "Dropped a Lando 3 global setting"],
  [/^Rewrote .* as /u, "Rewrote a legacy setting"],
  [
    /^.* is not an option of .* in Lando 3 or Lando 4\.$/u,
    "Setting unsupported by this service type in both versions",
  ],
  [/^.*Lando 4 cannot convert this Composer /u, "Composer setting not supported"],
];

export function diagnosticGroup(diagnostic: ConfigTranslateDiagnostic): string {
  if (diagnostic.message.startsWith("Conversion has no rule for ")) return "Conversion has no rule";
  return messageGroups.find(([pattern]) => pattern.test(diagnostic.message))?.[1] ?? "Other translator note";
}

export function refusalReason(error: { readonly message: string; readonly cause?: unknown }): string {
  if (error.cause instanceof Lando3UnsupportedRecipeError) {
    const { reason, keyPath } = error.cause;
    return reason === "invalid-option"
      ? `unsupported-recipe/${reason} (${publicKey(keyPath)})`
      : `unsupported-recipe/${reason}`;
  }
  if (error.cause instanceof LandofileValidationError) {
    const issue = error.cause.issues[0];
    return `invalid-converted-layer/${issue?.kind ?? "validation"}/${publicKey(issue?.path ?? [])}`;
  }
  if (error.message.startsWith("Failed to read the Lando 3 layer ")) return "invalid-legacy-yaml";
  if (error.message.startsWith("Cannot express the decoded ")) return "unrepresentable-layer-prefix";
  if (error.message.includes("can't switch the app from the ")) return "recipe-switch-with-live-variant";
  if (error.message === "config is a tagged file reference and was not read.") return "tagged-recipe-config";
  const category = [
    [/^Invalid (?:desired|directive fragment at) /u, "invalid-converted-layer"],
    [
      /^Translation emits |^Translation refers to |^Translation targets |^Diagnostics are not /u,
      "invalid-translation-result",
    ],
  ] as const;
  return category.find(([pattern]) => pattern.test(error.message))?.[1] ?? "other-translation-refusal";
}

export function defectReason(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return "Error";
  return "unknown defect";
}
