import { infoApp } from "@lando/engine/operations/info";
import { InfoAppResult } from "@lando/sdk/schema";
import { renderInfoAppResult } from "../../commands/info-render";
import type { LandoCommandSpec } from "../../spec/command-base";
import { serviceNamesFlag, specFlagsOf } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";

/**
 * `lando app:info` — native command metadata adapter.
 */

export const infoOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof infoApp>[0]> => {
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...(flags.deep === true ? { deep: true } : {}),
    ...(flags["create-config"] === true ? { createConfig: true } : {}),
    ...(services.length === 0 ? {} : { services }),
  };
};

export const infoSpec: LandoCommandSpec<InfoAppResult> = {
  resultSchema: InfoAppResult,
  id: "app:info",
  helpGroup: "common",
  mcpAllowed: true,
  summary: "Print provider-neutral runtime info for the current app.",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  flags: {
    deep: Flags.boolean({
      description: "Include the host agent-context env names actually forwarded.",
      default: false,
    }),
    "create-config": Flags.boolean({
      description:
        "Describe the container the next `lando start` would create for each service, without values.",
      default: false,
    }),
    service: Flags.string({
      char: "s",
      description: "Inspect a specific planned service (repeatable).",
      multiple: true,
    }),
  },
  run: (input) => infoApp(infoOptionsFromInput(input)),
  render: (result, _input, ctx) => renderInfoAppResult(result, ctx),
};
