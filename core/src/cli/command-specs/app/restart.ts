import { restartApp } from "@lando/engine/operations/restart";
import { withIncompleteStartNotice } from "@lando/engine/operations/start-incomplete-notice";
import { RestartAppResult } from "@lando/sdk/schema";
import { Effect } from "effect";
import { refreshAppCache } from "../../commands/app-cache-refresh";
import { renderRestartAppResult } from "../../commands/restart";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../spec/command-base";
import { serviceNamesFlag, specFlagsOf } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";
import { upgradeSnapshotFlags, upgradeSnapshotOptions } from "./upgrade-snapshot-flag";

export const restartOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof restartApp>[0]> => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...upgradeSnapshotOptions(flags),
    ...(services.length === 0 ? {} : { services }),
    ...(signal === undefined ? {} : { signal }),
  };
};

export const restartSpec = {
  resultSchema: RestartAppResult,
  id: "app:restart",
  helpGroup: "common",
  mcpAllowed: true,
  summary: "Restart the current app (stop + start).",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  usage: "[--service SERVICE]",
  flags: {
    ...upgradeSnapshotFlags,
    service: Flags.string({
      char: "s",
      description: "Restart a specific planned service without pulling in dependencies (repeatable).",
      multiple: true,
    }),
  },
  run: (input) => {
    const options = restartOptionsFromInput(input);
    return withIncompleteStartNotice(
      Effect.andThen(refreshAppCache({ capabilities: "live" }), restartApp(options)),
      {
        verb: "restart",
        ...(options.services === undefined ? {} : { services: options.services }),
      },
    );
  },
  render: (result, _input, ctx) => renderRestartAppResult(result, ctx),
} satisfies LandoCommandSpec<RestartAppResult>;
