import { previewStoragePrune, pruneAppStorage } from "@lando/engine/operations/storage-prune";
import { RedactionService } from "@lando/redaction/service";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { StoragePruneResult } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { CliInvocation } from "../../../../runtime/invocation-context";
import { renderStoragePruneResult, storagePruneConfirmation } from "../../../commands/storage-prune";
import { canRequestConfirmation, requireConfirmation } from "../../../require-confirmation";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../../spec/command-base";
import { yesFlag } from "../../../spec/confirmation-flag";
import { booleanFlag, specFlagsOf, stringArrayFlag } from "../../../spec/input-coercion";
import { Flags } from "../../../spec/metadata";

const runStoragePruneCommand = Effect.fn("StoragePruneCommand.run")(function* (input: unknown) {
  const signal = extractSpecAbortSignal(input);
  const options = signal === undefined ? {} : { signal };
  const flags = specFlagsOf(input);
  if (flags.approve !== undefined)
    return yield* pruneAppStorage({ ...options, approved: stringArrayFlag(flags, "approve") });
  if (booleanFlag(flags, "yes")) return yield* pruneAppStorage(options);
  // Only a preview that can end in a prompt may prepare the runtime, and it releases the app
  // lock before the prompt.
  const interactive = yield* canRequestConfirmation;
  const preview = yield* previewStoragePrune(undefined, interactive ? { prepare: true } : undefined);
  if (preview.volumes.length === 0)
    return { app: preview.app, containersRemoved: [], removed: [], skipped: [] };
  const approved = preview.volumes.flatMap(({ approval }) => (approval === undefined ? [] : [approval]));
  if (approved.length > 0) {
    const redaction = yield* RedactionService;
    const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
    yield* requireConfirmation({
      yes: false,
      message: storagePruneConfirmation(preview, redactor, DateTime.zoneMakeLocal()),
    });
  }
  return yield* pruneAppStorage({ ...options, approved }, preview.target);
});

export const storagePruneSpec = {
  id: "app:storage:prune",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  summary: "Delete this app's volumes that no service in the Landofile mounts.",
  flags: {
    approve: Flags.string({
      description:
        "Attempt deletion of this volume and its listed leftover containers using an approval token from storage:list (repeatable). Exit 1 if any token matches no candidate.",
      multiple: true,
    }),
    yes: yesFlag("Skip confirmation. Lando takes no snapshot; export wanted data first."),
  },
  resultSchema: StoragePruneResult,
  run: runStoragePruneCommand,
  completion: (result) => commandCompletionFromExitCode(result.unmatchedApprovals?.length ? 1 : 0),
  render: renderStoragePruneResult,
} satisfies LandoCommandSpec<StoragePruneResult>;
