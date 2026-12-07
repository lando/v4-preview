import { type PluginAddResult, PluginAddResultSchema } from "@lando/engine/operations/plugin-install";
import { NotImplementedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../../../runtime/invocation-context";
import { pluginAdd, renderPluginAddResult } from "../../../commands/plugin-add";
import { resolveNonInteractive } from "../../../prompts/answer-flags";
import type { LandoCommandSpec } from "../../../spec/command-base";
import { specArgsOf, specFlagsOf, stringFlag } from "../../../spec/input-coercion";
import { Args, Flags } from "../../../spec/metadata";

const extractInput = (input: unknown): { spec: string; trust: boolean; force: boolean } => {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  return {
    spec: stringFlag(args, "spec") ?? "",
    trust: flags.trust === true,
    force: flags.force === true,
  };
};

const missingSpecError = (): NotImplementedError =>
  new NotImplementedError({
    message: "meta:plugin:add requires a plugin spec argument.",
    commandId: "meta:plugin:add",
    remediation: "Pass an npm package spec, e.g. `lando plugin:add @lando/plugin-php`.",
  });

export const pluginAddSpec: LandoCommandSpec<PluginAddResult> = {
  resultSchema: PluginAddResultSchema,
  id: "meta:plugin:add",
  onlineAcquisition: true,
  summary: "Install a plugin (npm source) with manifest validation and trust prompt.",
  namespace: "meta",
  topLevelAlias: true,
  bootstrap: "minimal",
  args: {
    spec: Args.string({
      description: "Plugin spec (npm package name with optional @version).",
      required: false,
    }),
  },
  flags: {
    trust: Flags.boolean({
      description:
        "Trust the plugin and save that trust by package name (required for non-interactive installs).",
      default: false,
    }),
    force: Flags.boolean({ description: "Re-install even if already present.", default: false }),
  },
  run: Effect.fn("PluginAddCommand.run")(function* (input: unknown) {
    const parsed = extractInput(input);
    if (parsed.spec === "") {
      return yield* Effect.fail(missingSpecError());
    }
    return yield* pluginAdd({
      spec: parsed.spec,
      trust: parsed.trust,
      nonInteractive: resolveNonInteractive({ isTTY: (yield* CliInvocation).io.stdinIsTTY === true }),
    });
  }),
  render: (result) => renderPluginAddResult(result),
};
