import { checkApp } from "@lando/engine/operations/check";
import { infoApp } from "@lando/engine/operations/info";
import { previewAppChanges } from "@lando/engine/operations/preview-changes";
import { rebuildApp } from "@lando/engine/operations/rebuild";
import { restartApp } from "@lando/engine/operations/restart";
import { startApp } from "@lando/engine/operations/start";
import { stopApp } from "@lando/engine/operations/stop";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  CheckAppResult,
  InfoAppResult,
  PreviewAppResult,
  RebuildAppResult,
  RestartAppResult,
  StartAppResult,
  StopAppResult,
  StreamFrame,
} from "@lando/sdk/schema";
import { Context, Effect, Option, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  type AppCacheRefreshResult,
  AppCacheRefreshResultSchema,
  buildAppCacheRefreshDocument,
  refreshAppCache,
  renderPlainAppCacheRefreshResult,
} from "../commands/app-cache-refresh";
import { buildCheckSummary, renderPlainCheckAppResult } from "../commands/check";
import { maybePublishConfigUpgradeNotice } from "../commands/config-upgrade-notice";
import { renderInfoAppResult } from "../commands/info-render";
import {
  type OpenAppResult,
  OpenAppResultSchema,
  openApp,
  openOptionsFromInput,
  renderOpenAppResult,
} from "../commands/open";
import { validateOpenSelection } from "../commands/open-input";
import { renderPreviewAppResult } from "../commands/preview-changes";
import { renderPlainRebuildAppResult } from "../commands/rebuild";
import { renderRestartAppResult } from "../commands/restart";
import { publishShutdownWarnings } from "../commands/shutdown-summary";
import { buildStartSummary, renderPlainStartAppResult } from "../commands/start-result";
import { buildStopAppDocument, renderPlainStopAppResult } from "../commands/stop";
import { maskedResultText } from "../diagnostic-report";
import { uiDocumentResult } from "../renderer-boundary";
import { confirmCommand } from "../require-confirmation";
import { withRestorePointOffer } from "../restore-point-offer";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, serviceNamesFlag, specFlagsOf, stringArrayFlag } from "../spec/input-coercion";
import { activationOptionsFromInput, prepareWebInfo, prepareWebStart } from "./app-lifecycle-input";

const isPreview = (input: unknown): boolean => booleanFlag(specFlagsOf(input), "dry-run");

export const startOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof startApp>[0]> => ({
  ...activationOptionsFromInput(input),
  ...(booleanFlag(specFlagsOf(input), "park") ? { park: true } : {}),
});

/** Only the stored data says whether a restore point is needed, and a preview does not read it. */
const restorePointPreviewConflict =
  (command: "start" | "restart" | "rebuild") =>
  (input: unknown): CommandInputValidationError | undefined =>
    isPreview(input) && stringArrayFlag(specFlagsOf(input), "restore-point").length > 0
      ? new CommandInputValidationError({
          target: `app:${command}`,
          field: "restore-point",
          kind: "flag",
          reason: "conflict",
          message: `lando ${command}: --restore-point cannot be combined with --dry-run.`,
          remediation: `Remove --restore-point to preview the ${command}, or remove --dry-run to run it.`,
        })
      : undefined;

const validateStartInput = (input: unknown): CommandInputValidationError | undefined => {
  const conflict = restorePointPreviewConflict("start")(input);
  if (conflict !== undefined) return conflict;
  const options = startOptionsFromInput(input);
  if (isPreview(input) && booleanFlag(specFlagsOf(input), "web"))
    return new CommandInputValidationError({
      target: "app:start",
      field: "web",
      kind: "flag",
      reason: "conflict",
      message: "lando start: --web cannot be combined with --dry-run.",
      remediation: "Remove --web to preview the start, or remove --dry-run to start the app.",
    });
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

/** Tests substitute a successful start without a provider. */
export class StartCommandOverride extends Context.Service<
  StartCommandOverride,
  Effect.Effect<typeof StartAppResult.Type>
>()("@lando/core/cli/StartCommandOverride") {}

const runStartCommand = (input: unknown) => {
  const options = startOptionsFromInput(input);
  const started = Effect.gen(function* () {
    const override = yield* Effect.serviceOption(StartCommandOverride);
    if (Option.isSome(override)) return yield* override.value;
    return yield* withRestorePointOffer(
      input,
      Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), startApp(options)),
      {
        verb: "start",
        ...(options.services === undefined ? {} : { services: options.services }),
        ...(options.park === true ? { park: true } : {}),
      },
    );
  });
  return started.pipe(Effect.tap(() => maybePublishConfigUpgradeNotice(input).pipe(Effect.ignore)));
};

export const startSpec = {
  ...builtInMeta("app:start"),
  // The preview comes first: only it has the required `dryRun`.
  resultSchema: Schema.Union([PreviewAppResult, StartAppResult]),
  streaming: StreamFrame,
  validateInput: validateStartInput,
  bindInput: (input) => {
    const error = validateStartInput(input);
    return error === undefined ? Effect.succeed(input) : Effect.fail(error);
  },
  run: Effect.fnUntraced(function* (input: unknown) {
    if (isPreview(input))
      return yield* previewAppChanges({ operation: "start", ...startOptionsFromInput(input) });
    return yield* runStartCommand(input);
  }),
  prepareExecution: prepareWebStart(runStartCommand),
  render: (result) =>
    "dryRun" in result
      ? renderPreviewAppResult(result)
      : uiDocumentResult(buildStartSummary(result), () => renderPlainStartAppResult(result), {
          leadingNewline: true,
        }),
} satisfies LandoCommandSpec<PreviewAppResult | StartAppResult> & Pick<McpCommandSpec, "bindInput">;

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
  resultSchema: Schema.Union([PreviewAppResult, RestartAppResult]),
  validateInput: restorePointPreviewConflict("restart"),
  run: (input: unknown) => {
    const options = restartOptionsFromInput(input);
    if (isPreview(input)) return previewAppChanges({ operation: "restart", ...options });
    return withRestorePointOffer(
      input,
      Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), restartApp(options)),
      {
        verb: "restart",
        ...(options.services === undefined ? {} : { services: options.services }),
      },
    );
  },
  render: (result, _input, ctx) =>
    "dryRun" in result ? renderPreviewAppResult(result) : renderRestartAppResult(result, ctx),
} satisfies LandoCommandSpec<PreviewAppResult | RestartAppResult>;

export const rebuildOptionsFromInput = (input: unknown): NonNullable<Parameters<typeof rebuildApp>[0]> =>
  activationOptionsFromInput(input);

const rebuildQuestion = (services: ReadonlyArray<string> | undefined) => {
  const target =
    services === undefined ? "this app" : `services ${services.join(", ")} and their prerequisites`;
  return {
    message: `Rebuild ${target}? This recreates containers and discards anything not in the Landofile or a volume.`,
    steps:
      services === undefined
        ? ["Delete and recreate the containers of this app. Files kept only inside them are lost."]
        : [
            ...services.map(
              (service) =>
                `Delete and recreate the ${service} container. Files kept only inside it are lost.`,
            ),
            `Delete and recreate the containers of the services ${services.length === 1 ? "it depends" : "they depend"} on. Files kept only inside them are lost.`,
          ],
  };
};

export const runRebuildCommand = Effect.fn("RebuildCommand.run")(function* (input: unknown) {
  const options = rebuildOptionsFromInput(input);
  if (isPreview(input)) return yield* previewAppChanges({ operation: "rebuild", ...options });
  yield* confirmCommand(input, {
    commandId: "app:rebuild",
    ...rebuildQuestion(options.services),
  });
  return yield* withRestorePointOffer(
    input,
    Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), rebuildApp(options)),
    {
      verb: "rebuild",
      ...(booleanFlag(specFlagsOf(input), "yes") ? { yes: true } : {}),
      ...(options.services === undefined ? {} : { services: options.services }),
    },
  );
});

export const rebuildSpec = {
  ...builtInMeta("app:rebuild"),
  resultSchema: Schema.Union([PreviewAppResult, RebuildAppResult]),
  streaming: StreamFrame,
  validateInput: restorePointPreviewConflict("rebuild"),
  run: runRebuildCommand,
  render: (result) =>
    "dryRun" in result
      ? renderPreviewAppResult(result)
      : uiDocumentResult(buildStartSummary(result, "rebuild"), () => renderPlainRebuildAppResult(result), {
          leadingNewline: true,
        }),
} satisfies LandoCommandSpec<PreviewAppResult | RebuildAppResult>;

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
  render: (_result, _input, ctx) => maskedResultText(renderInfoAppResult, ctx),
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
