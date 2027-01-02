import type { AppIdentity, LoadScopedLandofile, ToolingTaskShape } from "@lando/sdk/schema";
import { Effect, Option } from "effect";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { declaredCapabilitiesFrom } from "./capability-source.ts";
import { plannerServices, resolveKnownEventSet } from "./event-set.ts";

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
  "pages",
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
  // Installed plugins rely on the full planner's implementation identity,
  // private plan cache and project approval context, even for command-only apps.
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  if (
    Option.isNone(graph) ||
    graph.value.plugins.some(({ source }) => source !== "bundled") ||
    graph.value.globalPlugins.some(({ source }) => source !== "bundled")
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
