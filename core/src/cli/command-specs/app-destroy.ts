import { resolve } from "node:path";
import { destroyApp, destroyAppAtRoot } from "@lando/engine/operations/destroy";
import { planDestroy, previewDestroy } from "@lando/engine/operations/destroy-preview";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { AbsolutePath, DestroyAppResult, DestroyPreview, ProviderId } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { buildDestroyAppDocument, renderPlainDestroyAppResult } from "../commands/destroy";
import { destroyQuestion, renderDestroyPreview } from "../commands/destroy-preview";
import { publishShutdownWarnings } from "../commands/shutdown-summary";
import { uiDocumentResult } from "../renderer-boundary";
import { confirmCommand } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringFlag } from "../spec/input-coercion";

const validateDestroyFlags = (
  flags: Readonly<Record<string, unknown>>,
): CommandInputValidationError | undefined => {
  if (!booleanFlag(flags, "keep-data")) return undefined;
  const conflicts = dataRemovalFlags(flags);
  if (conflicts.length === 0) return undefined;
  return new CommandInputValidationError({
    target: "app:destroy",
    field: "keep-data",
    kind: "flag",
    reason: "conflict",
    message: `lando destroy: --keep-data cannot be combined with ${conflicts.join(" or ")}.`,
    remediation:
      "Keep --keep-data and remove --volumes and --purge, or omit --keep-data to delete named data volumes.",
  });
};

const dataRemovalFlags = (flags: Readonly<Record<string, unknown>>): readonly string[] =>
  ["volumes", "purge"].filter((flag) => booleanFlag(flags, flag)).map((flag) => `--${flag}`);

export const runDestroyCommand = Effect.fn("DestroyCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const error = validateDestroyFlags(flags);
  if (error !== undefined) return yield* error;
  const rootFlag = stringFlag(flags, "root");
  const root =
    rootFlag === undefined ? undefined : AbsolutePath.make(resolve((yield* CliInvocation).cwd, rootFlag));
  const provider = stringFlag(flags, "provider");
  const options = {
    ...(provider === undefined ? {} : { providerId: ProviderId.make(provider) }),
    volumes: !booleanFlag(flags, "keep-data"),
    purgeCaches: booleanFlag(flags, "purge-caches"),
    purgeSnapshots: booleanFlag(flags, "purge"),
    yes: booleanFlag(flags, "yes"),
  };
  const plan = planDestroy(root === undefined ? { kind: "app" } : { kind: "missing", path: root }, options);
  if (booleanFlag(flags, "dry-run")) return yield* previewDestroy(plan);
  yield* confirmCommand(input, { commandId: "app:destroy", ...destroyQuestion(plan) });
  const result = yield* root === undefined ? destroyApp(options) : destroyAppAtRoot(root, options);
  yield* publishShutdownWarnings(result);
  return result;
});

export const destroySpec: LandoCommandSpec<DestroyPreview | DestroyAppResult> = {
  ...builtInMeta("app:destroy"),
  resultSchema: Schema.Union([DestroyPreview, DestroyAppResult]),
  validateInput: (input) => validateDestroyFlags(specFlagsOf(input)),
  run: runDestroyCommand,
  render: (result) =>
    "dryRun" in result
      ? renderDestroyPreview(result)
      : uiDocumentResult(buildDestroyAppDocument(result), () => renderPlainDestroyAppResult(result)),
};
