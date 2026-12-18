import { type PluginAddResult, PluginAddResultSchema } from "@lando/engine/operations/plugin-install";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { NotImplementedError } from "@lando/sdk/errors";
import { Effect, Predicate } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { pluginAdd, renderPluginAddResult } from "../commands/plugin-add";
import {
  type PluginBuildResult,
  PluginBuildResultSchema,
  pluginBuild,
  renderPluginBuildResult,
} from "../commands/plugin-build";
import {
  type PluginLinkResult,
  PluginLinkResultSchema,
  pluginLink,
  renderPluginLinkResult,
} from "../commands/plugin-link";
import {
  type PluginPublishOptions,
  type PluginPublishResult,
  PluginPublishResultSchema,
  pluginPublish,
  renderPluginPublishResult,
} from "../commands/plugin-publish";
import {
  type PluginRemoveResult,
  PluginRemoveResultSchema,
  pluginRemove,
  renderPluginRemoveResult,
} from "../commands/plugin-remove";
import {
  type PluginTestResult,
  PluginTestResultSchema,
  pluginTest,
  renderPluginTestResult,
} from "../commands/plugin-test";
import {
  type PluginTrustAuthoringRootResult,
  PluginTrustAuthoringRootResultSchema,
  PluginTrustCommandResultSchema,
  type PluginTrustListResult,
  type PluginTrustResult,
  type PluginTrustRevokeResult,
  pluginTrust,
  pluginTrustAuthoringRoot,
  pluginTrustList,
  pluginTrustRevoke,
  renderPluginTrustAuthoringRootResult,
  renderPluginTrustListResult,
  renderPluginTrustResult,
  renderPluginTrustRevokeResult,
} from "../commands/plugin-trust";
import {
  type PluginUnlinkResult,
  PluginUnlinkResultSchema,
  pluginUnlink,
  renderPluginUnlinkResult,
} from "../commands/plugin-unlink";
import { resolveNonInteractive } from "../prompts/answer-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";

export const pluginAddSpec: LandoCommandSpec<PluginAddResult> = {
  ...builtInMeta("meta:plugin:add"),
  resultSchema: PluginAddResultSchema,
  run: Effect.fn("PluginAddCommand.run")(function* (input: unknown) {
    const args = specArgsOf(input);
    const flags = specFlagsOf(input);
    const spec = stringFlag(args, "spec") ?? "";
    if (spec === "") {
      return yield* Effect.fail(
        new NotImplementedError({
          message: "meta:plugin:add requires a plugin spec argument.",
          commandId: "meta:plugin:add",
          remediation: "Pass an npm package spec or a Git repository, e.g. `lando plugin:add owner/repo`.",
        }),
      );
    }
    const cli = Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";
    return yield* pluginAdd({
      spec,
      trust: cli && flags.trust === true,
      nonInteractive: !cli || resolveNonInteractive({ isTTY: (yield* CliInvocation).io.stdinIsTTY === true }),
    });
  }),
  render: (result, _input, ctx) => renderPluginAddResult(result, ctx),
};

export const pluginBuildSpec: LandoCommandSpec<PluginBuildResult> = {
  ...builtInMeta("meta:plugin:build"),
  resultSchema: PluginBuildResultSchema,
  run: () => pluginBuild(),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result, _input, ctx) => renderPluginBuildResult(result, ctx),
};

export const pluginLinkSpec: LandoCommandSpec<PluginLinkResult> = {
  ...builtInMeta("meta:plugin:link"),
  resultSchema: PluginLinkResultSchema,
  run: (input) => {
    const path = stringFlag(specArgsOf(input), "path");
    return pluginLink(path === undefined ? {} : { path });
  },
  render: (result, _input, ctx) => renderPluginLinkResult(result, ctx),
};

export const pluginPublishSpec: LandoCommandSpec<PluginPublishResult> = {
  ...builtInMeta("meta:plugin:publish"),
  resultSchema: PluginPublishResultSchema,
  run: (input) =>
    Effect.flatMap(CliInvocation, (invocation) => {
      const flags = specFlagsOf(input);
      const tag = stringFlag(flags, "tag");
      const registry = stringFlag(flags, "registry");
      const options: PluginPublishOptions = {
        ...(tag === undefined ? {} : { tag }),
        ...(registry === undefined ? {} : { registry }),
        dryRun: flags["dry-run"] === true,
        noTest: flags["no-test"] === true,
        nonInteractive: resolveNonInteractive({
          noInteractive: flags["no-interactive"] === true,
          isTTY: invocation.io.stdinIsTTY === true,
        }),
      };
      return pluginPublish(options);
    }),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result, _input, ctx) => renderPluginPublishResult(result, ctx),
};

export const pluginRemoveSpec: LandoCommandSpec<PluginRemoveResult> = {
  ...builtInMeta("meta:plugin:remove"),
  resultSchema: PluginRemoveResultSchema,
  run: Effect.fn("PluginRemoveCommand.run")(function* (input: unknown) {
    const name = stringFlag(specArgsOf(input), "name") ?? "";
    if (name === "") {
      return yield* Effect.fail(
        new NotImplementedError({
          message: "meta:plugin:remove requires a plugin name argument.",
          commandId: "meta:plugin:remove",
          remediation: "Pass the plugin name, e.g. `lando plugin:remove @lando/plugin-php`.",
        }),
      );
    }
    return yield* pluginRemove({ name });
  }),
  render: (result, _input, ctx) => renderPluginRemoveResult(result, ctx),
};

export const pluginTestSpec: LandoCommandSpec<PluginTestResult> = {
  ...builtInMeta("meta:plugin:test"),
  resultSchema: PluginTestResultSchema,
  run: (input) => {
    const argv =
      typeof input === "object" && input !== null && "argv" in input && Array.isArray(input.argv)
        ? input.argv.filter((entry): entry is string => typeof entry === "string")
        : [];
    return pluginTest({ argv });
  },
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result, _input, ctx) => renderPluginTestResult(result, ctx),
};

type PluginTrustCommandResult = PluginTrustResult | PluginTrustListResult | PluginTrustRevokeResult;

export const pluginTrustSpec: LandoCommandSpec<PluginTrustCommandResult> = {
  ...builtInMeta("meta:plugin:trust"),
  resultSchema: PluginTrustCommandResultSchema,
  run: (input) => {
    const args = specArgsOf(input);
    const action = stringFlag(args, "action") ?? "";
    const name = stringFlag(args, "name") ?? "";
    if (action === "list") return pluginTrustList();
    if (action === "revoke") return pluginTrustRevoke({ name });
    return pluginTrust({ name: action });
  },
  render: (result, _input, ctx) => {
    if (result.kind === "list") return renderPluginTrustListResult(result, ctx);
    if (result.kind === "revoke") return renderPluginTrustRevokeResult(result, ctx);
    return renderPluginTrustResult(result, ctx);
  },
};

export const pluginTrustAuthoringRootSpec: LandoCommandSpec<PluginTrustAuthoringRootResult> = {
  ...builtInMeta("meta:plugin:trust-authoring-root"),
  resultSchema: PluginTrustAuthoringRootResultSchema,
  run: (input) => pluginTrustAuthoringRoot({ path: stringFlag(specArgsOf(input), "path") ?? "" }),
  render: (result, _input, ctx) => renderPluginTrustAuthoringRootResult(result, ctx),
};

export const pluginUnlinkSpec: LandoCommandSpec<PluginUnlinkResult> = {
  ...builtInMeta("meta:plugin:unlink"),
  resultSchema: PluginUnlinkResultSchema,
  run: (input) => pluginUnlink({ name: stringFlag(specArgsOf(input), "name") ?? "" }),
  render: (result, _input, ctx) => renderPluginUnlinkResult(result, ctx),
};
