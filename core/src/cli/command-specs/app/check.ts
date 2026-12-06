import { checkApp } from "@lando/engine/operations/check";
import { CheckAppResult } from "@lando/sdk/schema";
import { renderCheckAppResult } from "../../commands/check";
import type { LandoCommandSpec } from "../../spec/command-base";
import { specFlagsOf, stringArrayFlag } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";

/**
 * `lando app:check` — native command metadata adapter.
 */

export const checkOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof checkApp>[0]> => {
  const only = stringArrayFlag(specFlagsOf(input), "only");
  return only.length === 0 ? {} : { only };
};

export const checkSpec: LandoCommandSpec<CheckAppResult> = {
  resultSchema: CheckAppResult,
  id: "app:check",
  helpGroup: "common",
  mcpAllowed: true,
  summary: "Re-run the URL checks for the running app.",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  flags: {
    only: Flags.string({
      description: "Run only the check with this id (repeatable).",
      multiple: true,
    }),
  },
  run: (input) => checkApp(checkOptionsFromInput(input)),
  render: (result, _input, ctx) => renderCheckAppResult(result, ctx),
};
