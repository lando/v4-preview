import {
  type RemoteAddOptions,
  type RemoteEnvListOptions,
  RemoteEnvListResultSchema,
  type RemoteListOptions,
  RemoteListResultSchema,
  type RemoteSetupOptions,
  type RemoteSyncOptions,
  type RemoteTestOptions,
  appPull,
  appPush,
  appRemoteAdd,
  appRemoteEnvList,
  appRemoteList,
  appRemoteRemove,
  appRemoteSetup,
  appRemoteTest,
} from "@lando/engine/operations/remote";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  AppRemoteMutationResult,
  RemoteTestResult,
  SyncResult,
  type SyncResult as SyncResultType,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  renderRemoteEnvListResult,
  renderRemoteListResult,
  renderRemoteMutationResult,
  renderRemoteTestResult,
  renderSyncResult,
} from "../commands/remote";
import { confirmCommand } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import {
  booleanFlag,
  commandResultFormatAmong,
  specArgsOf,
  specFlagsOf,
  stringArrayFlag,
  stringFlag,
} from "../spec/input-coercion";

export const remoteFormatFromInput = (input: unknown): "text" | "json" =>
  commandResultFormatAmong(input, ["text", "json"], "text");

const onlyValue = (raw: string | undefined): ReadonlyArray<string> | undefined => {
  if (raw === undefined) return undefined;
  if (raw.length === 0) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
};

const remoteSelection = (
  flaggedRemote: string | undefined,
  selector: string | undefined,
): { readonly remote?: string; readonly env?: string } => {
  if (flaggedRemote !== undefined) {
    if (selector === undefined) return { remote: flaggedRemote };
    const separator = selector.indexOf("@");
    const env = separator === -1 ? selector : selector.slice(separator + 1);
    return { remote: flaggedRemote, ...(env.length === 0 ? {} : { env }) };
  }
  if (selector === undefined) return {};
  const separator = selector.indexOf("@");
  if (separator === -1) return { remote: selector };
  const remote = selector.slice(0, separator);
  const env = selector.slice(separator + 1);
  return {
    ...(remote.length === 0 ? {} : { remote }),
    ...(env.length === 0 ? {} : { env }),
  };
};

export const remoteSyncOptionsFromInput = (input: unknown): RemoteSyncOptions => {
  const flags = specFlagsOf(input);
  const args = specArgsOf(input);
  const selection = remoteSelection(stringFlag(flags, "remote"), stringFlag(args, "env"));
  const only = onlyValue(stringFlag(flags, "only"));
  return {
    ...selection,
    ...(only === undefined ? {} : { only }),
    ...(booleanFlag(flags, "no-snapshot") ? { noSnapshot: true } : {}),
    ...(booleanFlag(flags, "force") ? { force: true } : {}),
    ...(booleanFlag(flags, "yes") ? { yes: true } : {}),
    ...(booleanFlag(flags, "no-interactive") ? { noInteractive: true } : {}),
  };
};

export const remoteListOptionsFromInput = (input: unknown): RemoteListOptions => {
  const remote = stringFlag(specFlagsOf(input), "remote");
  return remote === undefined ? {} : { remote };
};

export const remoteAddOptionsFromInput = (input: unknown): RemoteAddOptions => {
  const flags = specFlagsOf(input);
  const args = specArgsOf(input);
  const name = stringFlag(args, "name") ?? stringFlag(flags, "remote") ?? "default";
  const source = stringFlag(args, "source") ?? "local";
  const config: { source: string; [key: string]: unknown } = { source };
  for (const value of stringArrayFlag(flags, "set")) {
    const eq = value.indexOf("=");
    if (eq <= 0) continue;
    config[value.slice(0, eq)] = value.slice(eq + 1);
  }
  return { name, config };
};

const runRemoteRemove = Effect.fn("RemoteRemoveCommand.run")(function* (input: unknown) {
  const name = stringFlag(specArgsOf(input), "name") ?? stringFlag(specFlagsOf(input), "remote");
  if (name !== undefined && name.trim() !== "") return yield* appRemoteRemove({ name });
  // The names only help pick a target; an app that cannot be read still gets the usage error.
  const listed = yield* Effect.result(appRemoteList());
  const names = Result.isSuccess(listed) ? listed.success.map((remote) => remote.name).sort() : [];
  return yield* new CommandInputValidationError({
    target: "app:remote:remove",
    field: "name",
    kind: "arg",
    reason: "required",
    message: `app:remote:remove requires a remote name.${
      names.length === 0 ? "" : ` Configured remotes: ${names.join(", ")}.`
    }`,
    remediation: `Pass the remote to remove, e.g. \`lando app:remote:remove ${names[0] ?? "dev"}\`.`,
  });
});

export const remoteTestOptionsFromInput = (input: unknown): RemoteTestOptions => {
  const flags = specFlagsOf(input);
  const args = specArgsOf(input);
  return remoteSelection(stringFlag(flags, "remote"), stringFlag(args, "env"));
};

export const remoteSetupOptionsFromInput = (input: unknown): RemoteSetupOptions => {
  const base = remoteTestOptionsFromInput(input);
  const flags = specFlagsOf(input);
  return { ...base, ...(booleanFlag(flags, "force") ? { force: true } : {}) };
};

export const remoteEnvListOptionsFromInput = (input: unknown): RemoteEnvListOptions =>
  remoteTestOptionsFromInput(input);

const confirmSync =
  (input: unknown): NonNullable<Parameters<typeof appPull>[2]> =>
  (question) =>
    confirmCommand(input, question);

export const pullSpec: LandoCommandSpec<SyncResultType> = {
  ...builtInMeta("app:pull"),
  resultSchema: SyncResult,
  run: (input) => appPull(remoteSyncOptionsFromInput(input), undefined, confirmSync(input)),
  render: (result, input, ctx) => renderSyncResult(result, remoteFormatFromInput(input), ctx),
};

export const pushSpec: LandoCommandSpec<SyncResultType> = {
  ...builtInMeta("app:push"),
  resultSchema: SyncResult,
  run: (input) => appPush(remoteSyncOptionsFromInput(input), undefined, confirmSync(input)),
  render: (result, input, ctx) => renderSyncResult(result, remoteFormatFromInput(input), ctx),
};

export const remoteAddSpec: LandoCommandSpec<AppRemoteMutationResult> = {
  ...builtInMeta("app:remote:add"),
  resultSchema: AppRemoteMutationResult,
  run: (input) => appRemoteAdd(remoteAddOptionsFromInput(input)),
  render: (result, input, ctx) =>
    renderRemoteMutationResult(result, "added", remoteFormatFromInput(input), ctx),
};

export const remoteListSpec: LandoCommandSpec<typeof RemoteListResultSchema.Type> = {
  ...builtInMeta("app:remote:list"),
  resultSchema: RemoteListResultSchema,
  run: (input) => appRemoteList(remoteListOptionsFromInput(input)),
  render: (result, input, ctx) => renderRemoteListResult(result, remoteFormatFromInput(input), ctx),
};

export const remoteRemoveSpec: LandoCommandSpec<AppRemoteMutationResult> = {
  ...builtInMeta("app:remote:remove"),
  resultSchema: AppRemoteMutationResult,
  run: runRemoteRemove,
  render: (result, input, ctx) =>
    renderRemoteMutationResult(result, "removed", remoteFormatFromInput(input), ctx),
};

export const remoteSetupSpec: LandoCommandSpec<RemoteTestResult> = {
  ...builtInMeta("app:remote:setup"),
  resultSchema: RemoteTestResult,
  run: (input) => appRemoteSetup(remoteSetupOptionsFromInput(input)),
  render: (result, input, ctx) => renderRemoteTestResult(result, remoteFormatFromInput(input), ctx),
};

export const remoteTestSpec: LandoCommandSpec<RemoteTestResult> = {
  ...builtInMeta("app:remote:test"),
  resultSchema: RemoteTestResult,
  run: (input) => appRemoteTest(remoteTestOptionsFromInput(input)),
  render: (result, input, ctx) => renderRemoteTestResult(result, remoteFormatFromInput(input), ctx),
};

export const remoteEnvListSpec: LandoCommandSpec<typeof RemoteEnvListResultSchema.Type> = {
  ...builtInMeta("app:remote:env:list"),
  resultSchema: RemoteEnvListResultSchema,
  run: (input) => appRemoteEnvList(remoteEnvListOptionsFromInput(input)),
  render: (result, input, ctx) => renderRemoteEnvListResult(result, remoteFormatFromInput(input), ctx),
};
