import { rebuildApp } from "@lando/engine/operations/rebuild";
import { withIncompleteStartNotice } from "@lando/engine/operations/start-incomplete-notice";
import { RebuildAppResult, StreamFrame } from "@lando/sdk/schema";
import { Effect } from "effect";
import { refreshAppCache } from "../../commands/app-cache-refresh";
import { renderRebuildAppResult } from "../../commands/rebuild";
import { requireConfirmation } from "../../require-confirmation";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../spec/command-base";
import { yesFlag } from "../../spec/confirmation-flag";
import { booleanFlag, serviceNamesFlag, specFlagsOf } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";
import { upgradeSnapshotFlags, upgradeSnapshotOptions } from "./upgrade-snapshot-flag";

export const rebuildOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof rebuildApp>[0]> => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...upgradeSnapshotOptions(flags),
    ...(services.length === 0 ? {} : { services }),
    ...(signal === undefined ? {} : { signal }),
  };
};

const confirmationMessage = (services: ReadonlyArray<string> | undefined): string => {
  const target =
    services === undefined ? "this app" : `services ${services.join(", ")} and their prerequisites`;
  return `Rebuild ${target}? This recreates containers and discards anything not in the Landofile or a volume.`;
};

export const runRebuildCommand = Effect.fn("RebuildCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const options = rebuildOptionsFromInput(input);
  const yes = booleanFlag(flags, "yes");
  yield* requireConfirmation({ yes, message: confirmationMessage(options.services) });
  return yield* withIncompleteStartNotice(
    Effect.andThen(refreshAppCache({ capabilities: "live" }), rebuildApp(options)),
    {
      verb: "rebuild",
      ...(options.services === undefined ? {} : { services: options.services }),
    },
  );
});

export const rebuildSpec = {
  resultSchema: RebuildAppResult,
  id: "app:rebuild",
  helpGroup: "common",
  summary: "Rebuild artifacts and restart the current app.",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  usage: "[--service SERVICE] [--no-snapshot] [--yes]",
  flags: {
    ...upgradeSnapshotFlags,
    yes: yesFlag("Skip the confirmation prompt."),
    service: Flags.string({
      char: "s",
      description: "Rebuild a specific planned service and its prerequisites (repeatable).",
      multiple: true,
    }),
  },
  streaming: StreamFrame,
  run: runRebuildCommand,
  render: (result, _input, ctx) => renderRebuildAppResult(result, ctx),
} satisfies LandoCommandSpec<RebuildAppResult>;
