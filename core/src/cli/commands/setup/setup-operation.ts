/**
 * `lando meta:setup` orchestration: prepares the host provider, CA, router, and shell integration.
 *
 * Provider precedence is flag, environment, configuration, interactive choice, default.
 */
import { config as writeConfig } from "@lando/engine/operations/config";
import {
  preflightGlobalProviderSwitch,
  switchGlobalProviderForSetup,
} from "@lando/engine/operations/setup-provider-switch";
import { ensureAppPlacement } from "@lando/engine/providers/app-placement";
import { HostProviderOverride } from "@lando/engine/providers/host-provider";
import {
  CAPABILITY_DEFAULT_PROVIDER_ID,
  readProviderEnvVar,
  resolveProviderSelection,
} from "@lando/engine/providers/precedence";
import { GlobalConfigOverride, GlobalConfigSources } from "@lando/engine/services/config";
import { resolveServiceInherit } from "@lando/http-client/network-trust";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { AppPlacementError } from "@lando/sdk/errors";
import {
  ConfigService,
  type Downloader,
  type FileSystem,
  GlobalAppService,
  InteractionService,
  type PathsService,
  PrivilegeService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import { CliInvocation } from "../../../runtime/invocation-context";
import { validateSetupNetworkTrust } from "../setup-network-trust";
import { runCaSetupStep } from "./setup-ca-step";
import { planSetupDryRun } from "./setup-dry-run";
import { runGitIgnoreSetupStep } from "./setup-git-ignore-step";
import { approveSetupHostChanges, planSetupHostChanges } from "./setup-host-changes";
import {
  type SetupResult,
  inputBooleanFlag,
  inputInstallDir,
  inputNetworkProbe,
  inputProviderFlag,
  sourceInstallDir,
} from "./setup-inputs";
import {
  applyLandoRootsPrivacy,
  applyLandoRootsRepair,
  planLandoRootsPrivacy,
  planLandoRootsRepair,
} from "./setup-lando-roots";
import { offerNetworkToContainers } from "./setup-network-offer";
import { makeRunPrivilege } from "./setup-privilege";
import {
  SYSTEM_RUNTIME_PROVIDERS,
  maybeSelectSetupProvider,
  setupProviderPlan,
} from "./setup-provider-selection";
import { runProviderSetupStep } from "./setup-provider-step";
import { runProxySetupStep, runShellProfileSetupStep, runShellServiceSetupStep } from "./setup-service-steps";
import { SetupStepFailedError, makeSetupReadinessRecorder, runFileSyncSetupStep } from "./setup-steps";

export const runSetupOperation: (
  input: unknown,
) => Effect.Effect<
  SetupResult,
  unknown,
  | ConfigService
  | GlobalConfigSources
  | PathsService
  | RuntimeProviderRegistry
  | HttpClient.HttpClient
  | Downloader
  | InteractionService
  | FileSystem
> = Effect.fn("SetupCommand.run")(function* (input: unknown) {
  const configService = yield* ConfigService;
  const registry = yield* RuntimeProviderRegistry;
  const globalConfig = yield* configService.load;

  const flag = inputProviderFlag(input);
  const captured = yield* Effect.serviceOption(GlobalConfigSources);
  const env = readProviderEnvVar(
    captured._tag === "None"
      ? (yield* CliInvocation).env
      : captured.value.sources.env
        ? captured.value.env
        : {},
  );
  const configRaw = globalConfig.defaultProvider;
  const config = configRaw ?? undefined;

  const resolution = resolveProviderSelection({
    ...(flag === undefined ? {} : { flag }),
    ...(env === undefined ? {} : { env }),
    ...(config === undefined ? {} : { config }),
    capabilityDefault: CAPABILITY_DEFAULT_PROVIDER_ID,
  });

  const userDataRootRaw = globalConfig.userDataRoot;
  const userDataRoot =
    typeof userDataRootRaw === "string" && userDataRootRaw.length > 0 ? userDataRootRaw : undefined;
  // A dry run writes nothing, not even the readiness record.
  const dryRun = inputBooleanFlag(input, "dry-run");
  const rootRepair = yield* planLandoRootsRepair();
  const rootPrivacy = yield* planLandoRootsPrivacy(rootRepair);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const recorder = makeSetupReadinessRecorder(
    dryRun ? undefined : userDataRoot,
    resolution.providerId,
    redaction._tag === "Some" ? redaction.value : undefined,
    (yield* CliInvocation).env,
    rootRepair !== undefined,
  );
  // With root-owned roots, the readiness record waits until setup has given them back.
  const startRecorder = Effect.andThen(recorder.start, Effect.addFinalizer(recorder.finish));
  if (!dryRun && rootRepair === undefined) yield* startRecorder;

  const interactionOption = yield* Effect.serviceOption(InteractionService);
  const interaction = interactionOption._tag === "Some" ? interactionOption.value : undefined;

  const selection = yield* maybeSelectSetupProvider({
    resolution,
    yes: inputBooleanFlag(input, "yes"),
    nonInteractive: dryRun || inputBooleanFlag(input, "no-interactive"),
    skipProvider: inputBooleanFlag(input, "skip-provider"),
    ...(interaction === undefined ? {} : { interaction }),
  });

  const selectedProvider = selection.providerId;
  recorder.setProvider(selectedProvider);
  const persistsSelection =
    !inputBooleanFlag(input, "skip-provider") &&
    (selection.source === "flag" || selection.source === "prompt");
  if (!persistsSelection) {
    const globalApp = yield* Effect.serviceOption(GlobalAppService);
    if (globalApp._tag === "Some") {
      const { root } = yield* globalApp.value.paths;
      yield* ensureAppPlacement({ kind: "global", id: "global", root }, selectedProvider).pipe(
        mapFailures((error) =>
          error instanceof AppPlacementError
            ? new AppPlacementError({
                app: error.app,
                message: error.message,
                desiredProviderId: error.desiredProviderId,
                realizedProviderId: error.realizedProviderId,
                remediation: `Run \`lando setup --provider=${selectedProvider}\` to switch persistently, or unset \`LANDO_PROVIDER\` to keep the existing provider.`,
              })
            : error,
        ),
      );
    }
  }
  const selectProvider = registry.select(setupProviderPlan(selectedProvider));
  const hostPrivilege = yield* Effect.serviceOption(PrivilegeService);
  const selectedProviderId = String(selectedProvider);

  if (dryRun) {
    return yield* planSetupDryRun({
      input,
      globalConfig,
      provider: yield* selectProvider,
      selectedProvider,
      selectionSource: selection.source,
      privilege: Option.getOrUndefined(hostPrivilege),
      recorder,
      rootRepair: rootRepair?.proposal,
      rootPrivacy: rootPrivacy?.proposal,
      interaction,
    });
  }

  const privilege = hostPrivilege._tag === "Some" ? yield* makeRunPrivilege(hostPrivilege.value) : undefined;
  const withRunPrivilege = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    privilege === undefined ? effect : Effect.provideService(effect, PrivilegeService, privilege);

  const hostNetwork = yield* validateSetupNetworkTrust(globalConfig, inputNetworkProbe(input)).pipe(
    Effect.tapError((cause) => recorder.recordFailure("network", cause)),
  );

  const shouldPersistProvider =
    (selection.source === "flag" || selection.source === "prompt") && selectedProvider !== config;
  const checkedSwitch = yield* preflightGlobalProviderSwitch(selectedProvider).pipe(
    Effect.tapError((cause) => recorder.recordFailure("provider", cause)),
  );

  const {
    network,
    globalConfig: settledConfig,
    save: saveNetworkAnswers,
  } = yield* offerNetworkToContainers({
    input,
    globalConfig,
    network: hostNetwork,
    interaction,
  }).pipe(Effect.tapError((cause) => recorder.recordFailure("network", cause)));

  // What this run settled on, for the steps below and for services that loaded their config before it.
  const withSetupChoices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProviderOverride, selectedProvider),
      Effect.provideService(GlobalConfigOverride, settledConfig),
    );
  const provider = yield* selectProvider.pipe(withSetupChoices);

  const plan = yield* planSetupHostChanges({
    input,
    provider,
    selectedProviderId,
    network,
    privilege,
    recorder,
    rootRepair: rootRepair?.proposal,
    rootPrivacy: rootPrivacy?.proposal,
  }).pipe(withSetupChoices);
  const hostChanges = yield* approveSetupHostChanges({ plan, input, interaction, privilege, recorder });
  if (rootRepair !== undefined) {
    yield* applyLandoRootsRepair(hostChanges.applier, rootRepair);
    yield* startRecorder;
  }
  if (rootPrivacy !== undefined) {
    yield* applyLandoRootsPrivacy(hostChanges.applier, rootPrivacy, recorder);
  }

  const savedNetwork = yield* saveNetworkAnswers.pipe(
    Effect.tapError((cause) => recorder.recordFailure("network", cause)),
  );

  yield* runProviderSetupStep({
    input,
    provider,
    selectedProviderId,
    network,
    inspectOptions: plan.inspectOptions,
    hostChanges: hostChanges.applier,
    recorder,
  }).pipe(withSetupChoices);

  const providerSwitch = yield* switchGlobalProviderForSetup(selectedProvider, {
    checked: checkedSwitch,
  }).pipe(
    withSetupChoices,
    Effect.tapError((cause) => recorder.recordFailure("provider", cause)),
  );
  if (!inputBooleanFlag(input, "skip-provider") && shouldPersistProvider) {
    yield* writeConfig({ subcommand: "set", key: "defaultProvider", value: selectedProviderId }).pipe(
      Effect.tapError((cause) => recorder.recordFailure("provider", cause)),
    );
  }
  const caHostChanges = {
    applier: hostChanges.applier,
    trustApproved: plan.proposals.some(
      ({ change }) => change.stage === "ca" && hostChanges.applier.approved(change.id) !== undefined,
    ),
  };
  const trustStores = yield* runCaSetupStep(input, caHostChanges, recorder, selectedProviderId).pipe(
    withSetupChoices,
  );
  yield* runProxySetupStep(input, recorder, hostChanges.applier, selectedProviderId).pipe(
    withSetupChoices,
    withRunPrivilege,
  );
  yield* runShellServiceSetupStep(input, recorder, selectedProviderId).pipe(withSetupChoices);

  if (userDataRoot !== undefined) {
    yield* runShellProfileSetupStep(input, userDataRoot, recorder);
    yield* runGitIgnoreSetupStep((yield* CliInvocation).env, userDataRoot);
  }

  const fileSyncStatus = yield* runFileSyncSetupStep({
    provider,
    input,
    userDataRoot,
    network,
    recorder,
    ...(globalConfig.defaultFileSyncEngine === undefined
      ? {}
      : { defaultEngine: globalConfig.defaultFileSyncEngine }),
  }).pipe(withSetupChoices);

  const failedStep = recorder.firstFailedStep();
  if (failedStep !== undefined) {
    const setupCommand =
      selectedProviderId in SYSTEM_RUNTIME_PROVIDERS
        ? `lando setup --provider=${selectedProviderId}`
        : "lando setup";
    return yield* Effect.fail(
      new SetupStepFailedError({
        stepId: failedStep.id,
        message: failedStep.evidence,
        remediation: failedStep.remediation ?? `Rerun \`${setupCommand}\` to resume host setup.`,
      }),
    );
  }

  const caInheritConfigured =
    resolveServiceInherit(globalConfig.serviceDefaults).tlsCa && savedNetwork.tls.ca.loadedCerts.length > 0;

  return {
    dryRun: false,
    providerId: provider.id,
    installDir: inputInstallDir(input) ?? sourceInstallDir(),
    fileSyncStatus,
    caInheritConfigured,
    ...(providerSwitch === undefined ? {} : { providerSwitch }),
    ...(trustStores === undefined ? {} : { trustStores }),
    hostChanges: hostChanges.outcomes(),
  } satisfies SetupResult;
}, Effect.scoped);
