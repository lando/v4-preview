import { mapFailures } from "@lando/sdk/command-result";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppIdentity,
  type LoadScopedLandofile,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  PathsService,
  PluginRegistry,
  ProcessRunner,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";

import { resolveAppIdentity } from "../planner/app-identity.ts";
import { planApp } from "../planner/assemble.ts";
import {
  applyAuthoredDependencies,
  applyAuthoredHealthcheck,
  validateAuthoredAppMount,
} from "../planner/authored.ts";
import { declaredCapabilitiesFrom, planWithCapabilitySource } from "../planner/capability-source.ts";
import { readAppDataIdentity } from "../planner/data-identity.ts";
import { plannerServices, resolveKnownEventSet } from "../planner/event-set.ts";
import { DEFAULT_ROUTER_DOMAIN } from "../planner/naming.ts";
import { FileSyncPolicy } from "../plugins/file-sync-policy.ts";
import {
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  pinProjectApprovalRoot,
} from "../project-approval/authorize.ts";
import { isUnsafeScratchId, scratchPathsFor } from "../scratch-app/identity.ts";

export { AppPlanner } from "@lando/sdk/services";
export {
  DEFAULT_ROUTER_DOMAIN,
  applyAuthoredDependencies,
  applyAuthoredHealthcheck,
  validateAuthoredAppMount,
};

export const layer = Layer.effect(
  AppPlanner,
  Effect.gen(function* () {
    const processRunner = yield* Effect.serviceOption(ProcessRunner);
    const paths = yield* PathsService;
    const policy = yield* FileSyncPolicy.make;
    const context = yield* Effect.context<PluginRegistry>();
    const declared = declaredCapabilitiesFrom(Context.get(context, PluginRegistry), paths.platform);
    return AppPlanner.of({
      plan: Effect.fn("AppPlanner.plan")(function* (landofile, options) {
        const registry = yield* RuntimeProviderRegistry;
        // The retained layer must not replace a preview's refusal or a nested operation's project pin.
        const prompt = yield* ProjectApprovalPrompt;
        const pin = (yield* ProjectApprovalRootPin) ?? Context.get(context, ProjectApprovalRootPin);
        const kind = options.kind ?? "user";
        const projectRoot = landofile.context.appRoot;
        const scratchName = landofile.document.name;
        const scratchId = kind === "scratch" && !isUnsafeScratchId(scratchName) ? scratchName : undefined;
        if (kind === "scratch" && scratchId === undefined)
          return yield* Effect.fail(
            new LandofileValidationError({
              message: "Cannot plan a scratch app without a safe scratch id.",
              remediation:
                "Acquire the scratch through `lando scratch:start` so Lando can name its instance.",
              file: projectRoot,
              issues: [],
            }),
          );
        const ownerRoot =
          scratchId === undefined ? projectRoot : String(scratchPathsFor(paths.scratchDir, scratchId).root);
        const identity = yield* resolveAppIdentity(
          ownerRoot,
          kind === "scratch" ? undefined : Option.getOrUndefined(processRunner),
        );
        const projectCoordinate =
          kind === "scratch" ? (yield* resolveAppIdentity(projectRoot, undefined)).appRoot : identity.appRoot;
        const scratchOwner =
          scratchId === undefined || projectCoordinate === identity.appRoot
            ? undefined
            : yield* Effect.tryPromise({
                try: async () => ({
                  id: scratchId,
                  owner: await pinProjectApprovalRoot(ownerRoot),
                  project: await pinProjectApprovalRoot(projectRoot),
                }),
                catch: () =>
                  new LandofileValidationError({
                    message: "Cannot verify the managed scratch owner for project approval.",
                    remediation: "Ensure both the project and managed scratch directories remain accessible.",
                    file: ownerRoot,
                    issues: [],
                  }),
              });
        const record =
          kind === "user" ? yield* readAppDataIdentity(identity).pipe(Effect.provide(context)) : null;
        const dataName = options.dataName ?? record?.name ?? landofile.document.name;
        const dataRoot = yield* canonicalMissingAppRoot(paths.roots.userDataRoot).pipe(
          mapFailures(
            () =>
              new LandofileValidationError({
                message: `Cannot establish ownership for Lando data root ${paths.roots.userDataRoot}.`,
                remediation:
                  "Make the Lando data root and its parent directories accessible before planning.",
                file: landofile.context.appRoot,
                issues: [],
              }),
          ),
        );
        const plannedIdentity = { ...identity, dataName, dataRoot: AbsolutePath.make(dataRoot) };
        const plan = yield* planWithCapabilitySource(
          { registry, declared },
          options.capabilities ?? "available",
          (placement) =>
            planApp({
              landofile,
              placement,
              appRoot: projectCoordinate,
              dataName,
              kind,
              identity: plannedIdentity,
              ...(scratchOwner === undefined ? {} : { scratchOwner }),
              purpose: options.purpose,
              ...(options.readOnly === true ? { readOnly: true } : {}),
            }).pipe(
              Effect.provideService(ProjectApprovalPrompt, prompt),
              Effect.provideService(ProjectApprovalRootPin, pin),
              Effect.provide(context),
              Effect.provideService(FileSyncPolicy, policy),
            ),
        );
        return { ...plan, root: identity.appRoot, identity: plannedIdentity };
      }),
    } satisfies Context.Service.Shape<typeof AppPlanner>);
  }),
);

// A service can contribute tasks, launchers and project files. Events and
// task environments also supply plan-level redaction inputs. Only use the
// checked discovery prefix when none of those need a fully assembled plan.
const catalogFields = new Set([
  "name",
  "lando",
  "provider",
  "includes",
  "commandAliases",
  "toolingEngine",
  "tooling",
  "toolingDefaults",
  "services",
]);

const needsPlanRedaction = (task: ToolingTaskShape) =>
  task.env !== undefined || task.vars !== undefined || task.cmds !== undefined;

export const resolveCommandMetadata = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  {
    identity,
    recordedDataName,
  }: { readonly identity: AppIdentity; readonly recordedDataName: string | null },
) {
  const document = landofile.document;
  if (
    Object.keys(document.services ?? {}).length > 0 ||
    document.toolingDefaults?.env !== undefined ||
    document.toolingDefaults?.vars !== undefined ||
    Object.values(document.tooling ?? {}).some(needsPlanRedaction) ||
    Object.keys(document).some((key) => !catalogFields.has(key))
  )
    return;
  const services = yield* plannerServices;
  if (services.pathsService === undefined) return;
  const declared = declaredCapabilitiesFrom(services.pluginRegistry, services.pathsService.platform);
  // An unavailable declaration or a refusal belongs to the normal planner,
  // which also owns failure attribution. Never select a live provider here.
  const known = yield* resolveKnownEventSet({
    ...services,
    landofile,
    identity,
    appRoot: identity.appRoot,
    dataName: recordedDataName ?? document.name,
    kind: "user",
    placement: (provider) => {
      const capabilities = declared(provider);
      return capabilities === undefined ? Effect.fail(undefined) : Effect.succeed({ provider, capabilities });
    },
  }).pipe(Effect.option);
  if (Option.isNone(known)) return;
  const { globalConfig, toolingResolution, landofilePath, endpointProjection } = known.value;
  if (
    globalConfig?.hostEvents !== undefined ||
    endpointProjection.preparedApp.activations.length > 0 ||
    Object.values(toolingResolution.tasks).some(needsPlanRedaction)
  )
    return;
  return {
    plan: undefined,
    sourcePath: landofilePath,
    tooling: {
      tasks: toolingResolution.tasks,
      provenance: toolingResolution.provenance,
      collisions: undefined,
    },
  };
});
