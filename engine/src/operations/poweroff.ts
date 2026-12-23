import { makeLandoPaths, normalizeHostPlatform } from "@lando/paths";
import { CommandConfirmationError, ScratchAppError } from "@lando/sdk/errors";
import {
  ConfigService,
  type FileSystem,
  type RuntimeProviderRegistry,
  ScratchAppService,
  type StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Option, Result, Schema } from "effect";
import { EngineMismatchError } from "../providers/app-placement.ts";
import { HostMaintenanceRegistry, teardownHostMaintainers } from "../runtime/host-maintenance.ts";
import { CORE_VERSION } from "../version.ts";
import { type GlobalStopError, type GlobalStopServices, globalStop } from "./global-stop.ts";
import {
  PoweroffAppResultSchema,
  PoweroffStopFailureSchema,
  type StopFailure,
  appResult,
  stopEntries,
} from "./poweroff-failures.ts";
import { readRunningInventory } from "./running-inventory.ts";
import { type StopAppError, stopAppAtRoot } from "./stop.ts";

export type PoweroffAppResult = typeof PoweroffAppResultSchema.Type;

const poweroffKeepFields = {
  keptGlobalApp: Schema.Boolean,
  keptScratchApps: Schema.Number,
};

export const PoweroffResultSchema = Schema.Struct({
  apps: Schema.Array(PoweroffAppResultSchema),
  ...poweroffKeepFields,
  runtimeServiceStopped: Schema.Boolean,
  runtimeServicePid: Schema.optionalKey(Schema.Number),
});

export type PoweroffResult = typeof PoweroffResultSchema.Type;

export class PoweroffStopError extends Schema.TaggedError<PoweroffStopError>()("PoweroffStopError", {
  message: Schema.NonEmptyString,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  apps: Schema.Array(PoweroffAppResultSchema),
  failures: Schema.Array(PoweroffStopFailureSchema),
  ...poweroffKeepFields,
}) {}

export interface PoweroffOptions {
  readonly keepGlobal?: boolean;
  /** Deletes no scratch app. */
  readonly keepScratch?: boolean;
  /** Deletes every scratch app Lando finds, without asking. */
  readonly yes?: boolean;
  /**
   * Approves deleting the scratch apps with these ids, before anything stops. Only they are deleted;
   * one that appears later is kept. When Lando finds scratch apps and neither this, `yes`, nor
   * `keepScratch` is set, poweroff fails with `CommandConfirmationError` and stops nothing.
   */
  readonly confirmScratchDeletion?: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, CommandConfirmationError>;
}

export type PoweroffServices =
  | ConfigService
  | FileSystem
  | GlobalStopServices
  | PrivateFileAccessService
  | RuntimeProviderRegistry
  | ScratchAppService
  | StateStore
  | Effect.Services<ReturnType<typeof stopAppAtRoot>>;

export type PoweroffError = CommandConfirmationError | GlobalStopError | PoweroffStopError | StopAppError;

type RuntimeServiceStopResult = { readonly terminated: boolean; readonly pid?: number };

const skippedEngineMismatch = (error: EngineMismatchError): PoweroffAppResult => ({
  kind: error.app.kind,
  appId: error.app.id,
  appRoot: error.app.root,
  providerId: error.realizedProviderId,
  outcome: "skipped",
  reason: `${error.message} ${error.remediation}`,
});

type RunningInventory = Effect.Success<ReturnType<typeof readRunningInventory>>;
type ScratchTargets = Effect.Success<RunningInventory["readScratch"]>["scratchTargets"];

const byId = (targets: ScratchTargets) =>
  [...targets.values()].sort((left, right) => left.id.localeCompare(right.id));

const SHOWN_SCRATCH_APPS = 10;

/** The scratch apps a bounded question names, and how many it only counts. */
export const shownScratchApps = (ids: ReadonlyArray<string>) => {
  const shown = ids.slice(0, SHOWN_SCRATCH_APPS);
  return { shown, more: ids.length - shown.length };
};

/** What poweroff does, in order, when it may delete these scratch apps. */
export const poweroffSteps = (ids: ReadonlyArray<string>): ReadonlyArray<string> => {
  const { shown, more } = shownScratchApps(ids);
  return [
    "Stop running Lando apps.",
    ...shown.map((id) => `Delete scratch app ${id} and its data.`),
    ...(more === 0 ? [] : [`Delete ${more} more scratch app${more === 1 ? "" : "s"}.`]),
  ];
};

const refuseScratchDeletion: NonNullable<PoweroffOptions["confirmScratchDeletion"]> = (ids) =>
  Effect.fail(
    new CommandConfirmationError({
      reason: "non-interactive",
      commandId: "apps:poweroff",
      flag: "yes",
      steps: poweroffSteps(ids),
      message: "Poweroff would delete scratch apps and nobody approved it, so nothing was stopped.",
      remediation:
        "Pass `yes: true` to delete every scratch app Lando finds, or `keepScratch: true` to delete none.",
    }),
  );

/** The scratch apps somebody approved deleting, or undefined when nobody has to approve. */
const approveScratchDeletion = Effect.fnUntraced(function* (
  inventory: RunningInventory,
  options: PoweroffOptions,
) {
  if (options.yes === true || options.keepScratch === true) return undefined;
  const { scratchTargets, failures } = yield* inventory.readScratch;
  // An unreadable list cannot show what would be lost, so nothing stops until the caller chooses.
  if (failures.length > 0)
    return yield* new PoweroffStopError({
      message: "Lando could not read its scratch apps, so it cannot show what poweroff would delete.",
      remediation:
        "Nothing was stopped. Fix the reported failure and retry, or pass --keep-scratch to delete no scratch app or --yes to delete every one Lando finds.",
      apps: [],
      failures: yield* stopEntries(failures),
      keptGlobalApp: options.keepGlobal === true,
      keptScratchApps: 0,
    });
  if (scratchTargets.size > 0)
    yield* (options.confirmScratchDeletion ?? refuseScratchDeletion)(
      byId(scratchTargets).map(({ id }) => id),
    );
  return scratchTargets;
});

export const poweroff = Effect.fn("AppsPoweroff.poweroff")(function* (
  options: PoweroffOptions = {},
): Effect.fn.Return<PoweroffResult, PoweroffError, PoweroffServices> {
  const inventory = yield* readRunningInventory();
  const approved = yield* approveScratchDeletion(inventory, options);
  const failures: StopFailure[] = [...inventory.failures];
  const apps: PoweroffAppResult[] = [];

  const userOrder = [...inventory.userTargets.values()].sort((left, right) =>
    `${left.appRoot}\0${left.appId}`.localeCompare(`${right.appRoot}\0${right.appId}`),
  );
  for (const target of userOrder) {
    const stopped = yield* stopAppAtRoot(target.appRoot, { providerId: target.providerId }, "poweroff").pipe(
      Effect.result,
    );
    if (Result.isFailure(stopped)) {
      if (stopped.failure instanceof EngineMismatchError) {
        apps.push(skippedEngineMismatch(stopped.failure));
        continue;
      }
      failures.push({
        kind: "user",
        appId: String(target.appId),
        appRoot: target.appRoot,
        providerId: String(target.providerId),
        error: stopped.failure,
      });
      continue;
    }
    apps.push(
      appResult(
        {
          kind: "user",
          appId: stopped.success.app,
          appRoot: target.appRoot,
          providerId: String(target.providerId),
        },
        stopped.success.outcome ?? "unchanged",
        stopped.success,
      ),
    );
  }

  const { scratchTargets, failures: scratchFailures } = yield* inventory.readScratch;
  failures.push(...scratchFailures);

  const scratches = yield* ScratchAppService;
  let keptScratch = 0;
  for (const target of byId(scratchTargets)) {
    const shown = approved?.get(target.id);
    // A reused id is another app: it was registered at another time than the one shown.
    const arrivedLater =
      approved !== undefined &&
      (shown === undefined || (target.created !== undefined && target.created !== shown.created));
    if (options.keepScratch === true || arrivedLater) {
      keptScratch += 1;
      continue;
    }
    const destroyed = yield* scratches
      .destroy(target.id, { keepVolumes: false, reason: "poweroff" })
      .pipe(Effect.result);
    if (Result.isFailure(destroyed)) {
      const error = destroyed.failure;
      // It lives on another engine, so keeping this runtime up would not protect it.
      if (error instanceof ScratchAppError && error.cause instanceof EngineMismatchError) {
        apps.push(skippedEngineMismatch(error.cause));
        continue;
      }
      failures.push({
        kind: "scratch",
        appId: target.id,
        appRoot: target.appRoot,
        providerId: String(target.providerId),
        error: destroyed.failure,
      });
      continue;
    }
    apps.push(
      appResult(
        {
          kind: "scratch",
          appId: target.id,
          appRoot: destroyed.success.app.root,
          providerId: String(target.providerId),
        },
        "destroyed",
      ),
    );
  }

  const keepGlobal = options.keepGlobal === true;
  const globalTargetResult = keepGlobal
    ? undefined
    : yield* inventory.resolveGlobalTarget.pipe(Effect.result);
  const globalTarget =
    globalTargetResult !== undefined && Result.isSuccess(globalTargetResult)
      ? globalTargetResult.success
      : undefined;
  if (globalTargetResult !== undefined && Result.isFailure(globalTargetResult))
    failures.push({
      kind: "global",
      appId: "global",
      appRoot: "",
      providerId: "global",
      error: globalTargetResult.failure,
    });
  if (globalTarget === undefined || failures.length > 0) {
    apps.push(
      appResult(
        {
          kind: "global",
          appId: "global",
          appRoot: globalTarget?.root ?? "",
          providerId: String(globalTarget?.providerId ?? "global"),
        },
        "skipped",
      ),
    );
  } else {
    const stopped = yield* globalStop({ target: globalTarget, triggeredBy: "apps:poweroff" }).pipe(
      Effect.result,
    );
    if (Result.isFailure(stopped)) {
      if (stopped.failure instanceof EngineMismatchError) apps.push(skippedEngineMismatch(stopped.failure));
      else
        failures.push({
          kind: "global",
          appId: "global",
          appRoot: globalTarget.root,
          providerId: String(globalTarget.providerId),
          error: stopped.failure,
        });
    } else {
      apps.push(
        appResult(
          {
            kind: "global",
            appId: "global",
            appRoot: globalTarget.root,
            providerId: String(globalTarget.providerId),
          },
          stopped.success.outcome,
          stopped.success,
        ),
      );
    }
  }

  const kept = { keptGlobalApp: keepGlobal, keptScratchApps: keptScratch };
  if (failures.length > 0) {
    return yield* Effect.fail(
      new PoweroffStopError({
        message: `Failed to power off ${failures.length === 1 ? "one app" : `${failures.length} apps`}.`,
        remediation:
          "Resolve each reported failure and retry `lando poweroff`; the managed runtime was left running.",
        apps,
        failures: yield* stopEntries(failures),
        ...kept,
      }),
    );
  }

  const runtimeService =
    globalTarget !== undefined && keptScratch === 0
      ? yield* stopManagedRuntimeService
      : ({ terminated: false } satisfies RuntimeServiceStopResult);
  return {
    apps,
    ...kept,
    runtimeServiceStopped: runtimeService.terminated,
    ...(runtimeService.pid === undefined ? {} : { runtimeServicePid: runtimeService.pid }),
  };
});

const stopManagedRuntimeService: Effect.Effect<
  RuntimeServiceStopResult,
  never,
  ConfigService | PrivateFileAccessService
> = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(HostMaintenanceRegistry);
  if (Option.isNone(service)) return { terminated: false };
  const config = yield* ConfigService;
  const userDataRoot = yield* config.get("userDataRoot");
  if (userDataRoot === undefined) return { terminated: false };
  const privateFileAccess = yield* PrivateFileAccessService;
  const platform = normalizeHostPlatform();
  const paths = makeLandoPaths({ userDataRoot, platform });
  const stateStore = makeStateStore({ privateFileAccess, roots: paths.roots, writer: CORE_VERSION });
  const result = yield* teardownHostMaintainers(service.value, {
    paths,
    platform,
    privateFileAccess,
    stateStore,
  });
  return result satisfies RuntimeServiceStopResult;
});
