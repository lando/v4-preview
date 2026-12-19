import { resolve } from "node:path";
import { checkApp } from "@lando/engine/operations/check";
import { destroyApp, destroyAppAtRoot } from "@lando/engine/operations/destroy";
import { infoApp } from "@lando/engine/operations/info";
import { rebuildApp } from "@lando/engine/operations/rebuild";
import { restartApp } from "@lando/engine/operations/restart";
import { startApp } from "@lando/engine/operations/start";
import { withIncompleteStartNotice } from "@lando/engine/operations/start-incomplete-notice";
import { stopApp } from "@lando/engine/operations/stop";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  CheckAppResult,
  DestroyAppResult,
  InfoAppResult,
  ProviderId,
  RebuildAppResult,
  RestartAppResult,
  StartAppResult,
  StopAppResult,
  StreamFrame,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import {
  type AppCacheRefreshResult,
  AppCacheRefreshResultSchema,
  buildAppCacheRefreshDocument,
  refreshAppCache,
  renderPlainAppCacheRefreshResult,
} from "../commands/app-cache-refresh";
import { buildCheckSummary, renderPlainCheckAppResult } from "../commands/check";
import { buildDestroyAppDocument, renderPlainDestroyAppResult } from "../commands/destroy";
import { renderInfoAppResult } from "../commands/info-render";
import {
  type OpenAppResult,
  OpenAppResultSchema,
  openApp,
  openOptionsFromInput,
  renderOpenAppResult,
} from "../commands/open";
import { validateOpenSelection } from "../commands/open-input";
import { renderPlainRebuildAppResult } from "../commands/rebuild";
import { renderRestartAppResult } from "../commands/restart";
import { publishShutdownWarnings } from "../commands/shutdown-summary";
import { buildStartSummary, renderPlainStartAppResult } from "../commands/start-result";
import { buildStopAppDocument, renderPlainStopAppResult } from "../commands/stop";
import { uiDocumentResult } from "../renderer-boundary";
import { requireConfirmation } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import {
  booleanFlag,
  serviceNamesFlag,
  specFlagsOf,
  stringArrayFlag,
  stringFlag,
} from "../spec/input-coercion";
import { activationOptionsFromInput, prepareWebInfo, prepareWebStart } from "./app-lifecycle-input";

export const startOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof startApp>[0]> => ({
  ...activationOptionsFromInput(input),
  ...(booleanFlag(specFlagsOf(input), "park") ? { park: true } : {}),
});

const validateStartInput = (input: unknown): CommandInputValidationError | undefined => {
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

const runStartCommand = (input: unknown) => {
  const options = startOptionsFromInput(input);
  return withIncompleteStartNotice(
    Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), startApp(options)),
    {
      verb: "start",
      ...(options.services === undefined ? {} : { services: options.services }),
      ...(options.park === true ? { park: true } : {}),
    },
  );
};

export const startSpec = {
  ...builtInMeta("app:start"),
  resultSchema: StartAppResult,
  streaming: StreamFrame,
  validateInput: validateStartInput,
  bindInput: (input) => {
    const error = validateStartInput(input);
    return error === undefined ? Effect.succeed(input) : Effect.fail(error);
  },
  run: runStartCommand,
  prepareExecution: prepareWebStart(runStartCommand),
  render: (result) =>
    uiDocumentResult(buildStartSummary(result), () => renderPlainStartAppResult(result), {
      leadingNewline: true,
    }),
} satisfies LandoCommandSpec<StartAppResult> & Pick<McpCommandSpec, "bindInput">;

export const stopOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof stopApp>[0]> => {
  const services = serviceNamesFlag(specFlagsOf(input));
  return services.length === 0 ? {} : { services };
};

export const stopSpec: LandoCommandSpec<StopAppResult> = {
  ...builtInMeta("app:stop"),
  resultSchema: StopAppResult,
  run: (input) => stopApp(stopOptionsFromInput(input)).pipe(Effect.tap(publishShutdownWarnings)),
  render: (result) => uiDocumentResult(buildStopAppDocument(result), () => renderPlainStopAppResult(result)),
};

export const restartOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof restartApp>[0]> =>
  activationOptionsFromInput(input);

export const restartSpec = {
  ...builtInMeta("app:restart"),
  resultSchema: RestartAppResult,
  run: (input) => {
    const options = restartOptionsFromInput(input);
    return withIncompleteStartNotice(
      Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), restartApp(options)),
      {
        verb: "restart",
        ...(options.services === undefined ? {} : { services: options.services }),
      },
    );
  },
  render: (result, _input, ctx) => renderRestartAppResult(result, ctx),
} satisfies LandoCommandSpec<RestartAppResult>;

export const rebuildOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof rebuildApp>[0]> =>
  activationOptionsFromInput(input);

const rebuildConfirmationMessage = (services: ReadonlyArray<string> | undefined): string => {
  const target =
    services === undefined ? "this app" : `services ${services.join(", ")} and their prerequisites`;
  return `Rebuild ${target}? This recreates containers and discards anything not in the Landofile or a volume.`;
};

export const runRebuildCommand = Effect.fn("RebuildCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const options = rebuildOptionsFromInput(input);
  const yes = booleanFlag(flags, "yes");
  yield* requireConfirmation({ yes, message: rebuildConfirmationMessage(options.services) });
  return yield* withIncompleteStartNotice(
    Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), rebuildApp(options)),
    {
      verb: "rebuild",
      ...(options.services === undefined ? {} : { services: options.services }),
    },
  );
});

export const rebuildSpec = {
  ...builtInMeta("app:rebuild"),
  resultSchema: RebuildAppResult,
  streaming: StreamFrame,
  run: runRebuildCommand,
  render: (result) =>
    uiDocumentResult(buildStartSummary(result, "rebuild"), () => renderPlainRebuildAppResult(result), {
      leadingNewline: true,
    }),
} satisfies LandoCommandSpec<RebuildAppResult>;

const destroyConfirmation = (
  root: string | undefined,
  deletes: { readonly volumes: boolean; readonly snapshots: boolean; readonly caches: boolean },
): string => {
  const items = [
    "containers",
    ...(deletes.volumes ? ["data volumes"] : []),
    ...(deletes.snapshots ? ["snapshots"] : []),
    ...(deletes.caches ? ["cache volumes", "built images"] : []),
  ];
  const list = items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  const subject = root === undefined ? `this app's ${list}` : `the ${list} left by ${root}`;
  return `Delete ${subject}?${deletes.volumes ? "" : " Named data volumes are kept."}`;
};

export const runDestroyCommand = Effect.fn("DestroyCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const volumes = booleanFlag(flags, "volumes") || booleanFlag(flags, "purge");
  const rootFlag = stringFlag(flags, "root");
  const root = rootFlag === undefined ? undefined : resolve((yield* CliInvocation).cwd, rootFlag);
  yield* requireConfirmation({
    yes: booleanFlag(flags, "yes"),
    message: destroyConfirmation(root, {
      volumes,
      snapshots: booleanFlag(flags, "purge"),
      caches: booleanFlag(flags, "purge-caches"),
    }),
  });
  const options = {
    ...(stringFlag(flags, "provider") === undefined
      ? {}
      : { providerId: ProviderId.make(stringFlag(flags, "provider") ?? "") }),
    volumes,
    purgeCaches: booleanFlag(flags, "purge-caches"),
    purgeSnapshots: booleanFlag(flags, "purge"),
    yes: booleanFlag(flags, "yes"),
  };
  const result = yield* root === undefined ? destroyApp(options) : destroyAppAtRoot(root, options);
  yield* publishShutdownWarnings(result);
  return result;
});

export const destroySpec: LandoCommandSpec<DestroyAppResult> = {
  ...builtInMeta("app:destroy"),
  resultSchema: DestroyAppResult,
  run: runDestroyCommand,
  render: (result) =>
    uiDocumentResult(buildDestroyAppDocument(result), () => renderPlainDestroyAppResult(result)),
};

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
  ...builtInMeta("app:info"),
  resultSchema: InfoAppResult,
  run: (input) => infoApp(infoOptionsFromInput(input)),
  prepareExecution: prepareWebInfo(infoOptionsFromInput),
  render: (result, _input, ctx) => renderInfoAppResult(result, ctx),
};

export const checkOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof checkApp>[0]> => {
  const only = stringArrayFlag(specFlagsOf(input), "only");
  return only.length === 0 ? {} : { only };
};

export const checkSpec: LandoCommandSpec<CheckAppResult> = {
  ...builtInMeta("app:check"),
  resultSchema: CheckAppResult,
  run: (input) => checkApp(checkOptionsFromInput(input)),
  render: (result) =>
    uiDocumentResult(buildCheckSummary(result), () => renderPlainCheckAppResult(result), {
      leadingNewline: true,
    }),
};

export const openSpec: LandoCommandSpec<OpenAppResult> = {
  ...builtInMeta("app:open"),
  resultSchema: OpenAppResultSchema,
  validateInput: (input) => validateOpenSelection(openOptionsFromInput(input)),
  run: (input) => openApp(openOptionsFromInput(input)),
  render: (result, input, ctx) => renderOpenAppResult(result, ctx, openOptionsFromInput(input)),
};

export const appCacheRefreshSpec: LandoCommandSpec<AppCacheRefreshResult> = {
  ...builtInMeta("app:cache:refresh"),
  resultSchema: AppCacheRefreshResultSchema,
  run: () => refreshAppCache({ capabilities: "declared-first", purpose: "create" }),
  render: (result) =>
    uiDocumentResult(buildAppCacheRefreshDocument(result), () => renderPlainAppCacheRefreshResult(result)),
};
