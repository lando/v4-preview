import { startApp } from "@lando/engine/operations/start";
import { withIncompleteStartNotice } from "@lando/engine/operations/start-incomplete-notice";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { StartAppResult, StreamFrame } from "@lando/sdk/schema";
import { Effect } from "effect";
import { refreshAppCache } from "../../commands/app-cache-refresh";
import { renderStartAppResult } from "../../commands/start-result";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../spec/command-base";
import { booleanFlag, serviceNamesFlag, specFlagsOf } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";
import { upgradeSnapshotFlags, upgradeSnapshotOptions } from "./upgrade-snapshot-flag";

/**
 * `lando app:start` — native command metadata adapter.
 */

export const startOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof startApp>[0]> => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...upgradeSnapshotOptions(flags),
    ...(services.length === 0 ? {} : { services }),
    ...(booleanFlag(flags, "park") ? { park: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  };
};

/** `--park` names what it parks, so it is refused before anything reads the app. */
const validateInput = (input: unknown): CommandInputValidationError | undefined => {
  const options = startOptionsFromInput(input);
  return options.park === true && options.services === undefined
    ? new CommandInputValidationError({
        target: "app:start",
        field: "park",
        kind: "flag",
        reason: "requires",
        message: "lando start: --park needs at least one --service.",
        remediation: "Name each service to park with `--service`, for example `lando start -s web --park`.",
      })
    : undefined;
};

export const startSpec = {
  resultSchema: StartAppResult,
  id: "app:start",
  helpGroup: "common",
  mcpAllowed: true,
  summary: "Start the current Lando app.",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  usage: "[--service SERVICE] [--park]",
  flags: {
    ...upgradeSnapshotFlags,
    service: Flags.string({
      char: "s",
      description: "Service to start, with its prerequisites (repeatable).",
      multiple: true,
    }),
    park: Flags.boolean({
      description:
        "Park the named services: run Lando's holding process instead of each service's own, so you can work in it before its command works. Prerequisites start normally; `lando start` runs the service's own process again.",
    }),
  },
  streaming: StreamFrame,
  validateInput,
  bindInput: (input) => {
    const error = validateInput(input);
    return error === undefined ? Effect.succeed(input) : Effect.fail(error);
  },
  run: (input) => {
    const options = startOptionsFromInput(input);
    return withIncompleteStartNotice(
      Effect.andThen(refreshAppCache({ capabilities: "live" }), startApp(options)),
      {
        verb: "start",
        ...(options.services === undefined ? {} : { services: options.services }),
        ...(options.park === true ? { park: true } : {}),
      },
    );
  },
  render: (result, _input, ctx) => renderStartAppResult(result, ctx),
} satisfies LandoCommandSpec<StartAppResult> & Pick<McpCommandSpec, "bindInput">;
