import { existsSync } from "node:fs";
import { join } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import { pluginCommandClaims } from "@lando/engine/commands/plugin-command-claims";
import { configRootFailure } from "@lando/engine/config/roots";
import { installedPluginRegistryPath } from "@lando/engine/plugins/installed-registry-file";
import {
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  confirmProjectHostApproval,
  missingProjectApproval,
  pinProjectApprovalRoot,
  saveHeldProjectApprovals,
  verifyNativeProjectRootPin,
} from "@lando/engine/project-approval/authorize";
import { projectScriptDigests } from "@lando/engine/project-approval/scripts";
import { type PendingApprovals, PendingProjectApprovals } from "@lando/engine/project-approval/store";
import { admitProjectCode } from "@lando/engine/project-approval/typescript";
import { admitScratchFork } from "@lando/engine/scratch-app/fork-source";
import { layer as fileSystemLayer } from "@lando/engine/services/file-system";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { CORE_VERSION } from "@lando/engine/version";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { currentDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeLandoPaths } from "@lando/paths";
import { InteractionService, PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer, Result } from "effect";
import { makeInteractionService } from "../interaction/service.ts";
import { getInteractionServiceOverride } from "../interaction/testing-override.ts";
import type { CliInvocationContext } from "../runtime/invocation-context.ts";
import { preCommandOutputMode, staticDispatcherSplit } from "./failure-output.ts";
import type { InvocationHead } from "./invocation-parse.ts";
import { projectApprovalPromptEligible } from "./project-approval-interaction.ts";
import { invocationProjectPlugins, projectPluginServices } from "./project-plugin-services.ts";

/** Save what routing held, once the command it is for is known. */
export const saveRoutedProjectApprovals = (held: PendingApprovals, context: CliInvocationContext) =>
  saveHeldProjectApprovals(held).pipe(
    Effect.provideService(ProjectApprovalRootPin, context.projectApprovalRootPin),
    Effect.provide(
      layerAt(makeLandoPaths(context).roots, { writer: CORE_VERSION }, context.privateFileAccess),
    ),
  );

/**
 * Review the project's own code that Lando runs: its TypeScript layers, which native routing can read
 * while it resolves aliases, even for help, and its plugins.
 */
export const reviewProjectCode = Effect.fnUntraced(function* (input: {
  readonly argv: readonly string[];
  readonly head: InvocationHead;
  readonly context: CliInvocationContext;
  readonly configRenderer: string | undefined;
  readonly dispatcherGlobals?: readonly string[];
  readonly targetGlobalLandofile?: true;
  /** What to review once the command is known. Routing needs the TypeScript layers, and can go on without plugins. */
  readonly code?: "typescript" | "plugins" | "all";
  /** The command's own arguments, when the command is not one of Lando's. */
  readonly commandArgv?: readonly string[];
  /** Review the plugins only when one of them has this command. */
  readonly declaring?: string;
  /** Set when running the command is the approval, so nothing is asked. */
  readonly approves?: true;
  /** The project, when it is not the one around the current directory. */
  readonly root?: string;
}) {
  const { argv, head, context } = input;
  const globalPaths = input.targetGlobalLandofile ? makeLandoPaths(context) : undefined;
  const named = globalPaths?.globalAppRoot ?? input.root;
  const found = named
    ? { kind: "found" as const, directory: named }
    : yield* Effect.tryPromise({
        try: async () => currentDiscoveryOperation()?.resolver.resolve(context.cwd),
        catch: configRootFailure,
      }).pipe(
        // Routing and command execution already own invalid-root diagnostics.
        Effect.catchTag("ConfigError", () => Effect.succeed(undefined)),
      );
  if (found?.kind !== "found") return;
  if (input.targetGlobalLandofile && !existsSync(found.directory)) return;
  const { pin, root } = yield* Effect.tryPromise({
    try: async () => {
      const pin =
        (named === undefined && context.projectApprovalRootPin) ||
        (await pinProjectApprovalRoot(found.directory));
      const { root } = await verifyNativeProjectRootPin(pin, found.directory);
      return { pin, root };
    },
    catch: () =>
      missingProjectApproval(found.directory, [{ kind: "project-root", file: found.directory, path: [] }]),
  });
  const selection = yield* Effect.result(presentLandofileLayers(root));
  // The layer reader handles conflicting forms before invoking any evaluator.
  if (Result.isFailure(selection)) return;
  const layers = selection.success;
  const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
  const split = staticDispatcherSplit(argv, head);
  const globals = input.dispatcherGlobals ?? head.headGlobals;
  // Routing doesn't know the command yet. Any of the scripts can be it, and the flag can follow it.
  const separator = argv.indexOf("--");
  const explicit = (
    input.dispatcherGlobals ?? argv.slice(0, separator === -1 ? undefined : separator)
  ).includes("--trust-project");
  const routing = input.dispatcherGlobals === undefined;
  const trustedScripts = explicit && routing ? yield* projectScriptDigests(root) : undefined;
  const code = input.code ?? (routing ? "all" : "typescript");
  const reviewsPlugins =
    !input.targetGlobalLandofile &&
    code !== "typescript" &&
    existsSync(installedPluginRegistryPath(join(root, ".lando", "plugins")));
  const layersToReview = code === "plugins" ? [] : files;
  const reviewed = { pin, root, explicit, trustedScripts, pluginsApproved: false };
  if (layersToReview.length === 0 && (!reviewsPlugins || (routing && !explicit))) return reviewed;
  const output = preCommandOutputMode({
    argv: globals,
    env: context.env,
    configRenderer: input.configRenderer,
  });
  const nonInteractive =
    routing || !projectApprovalPromptEligible(output, input.commandArgv ?? split?.command.argv ?? []);
  const interaction =
    (!nonInteractive && getInteractionServiceOverride()) ||
    makeInteractionService({ defaultMode: nonInteractive ? "non-interactive" : "auto" });
  const paths = globalPaths ?? makeLandoPaths(context);
  const { declaring } = input;
  const plugins = Effect.map(invocationProjectPlugins(root, context, { beforeRuntime: true }), (selection) =>
    declaring !== undefined &&
    !pluginCommandClaims(selection?.waiting.map(({ manifest }) => manifest) ?? []).some(
      ({ id, aliases }) => id === declaring || aliases.includes(declaring),
    )
      ? undefined
      : selection,
  );
  const admission = admitProjectCode(
    {
      appRoot: root,
      files: layersToReview,
      ...(reviewsPlugins
        ? {
            pluginsMayWait: routing && !explicit,
            // The command that needs a plugin reports why it can't run.
            plugins: routing
              ? Effect.map(plugins, (selection) => selection && { ...selection, refused: [] })
              : plugins,
          }
        : {}),
    },
    (request) =>
      explicit || input.approves === true
        ? Effect.succeed(true)
        : confirmProjectHostApproval(request).pipe(Effect.provideService(InteractionService, interaction)),
  ).pipe(
    Effect.tap((approved) =>
      // Tasks can come from a plugin, and the saved ones were made without it.
      approved ? invalidateAppToolingCaches({ cacheRoot: paths.roots.userCacheRoot }) : Effect.void,
    ),
    Effect.provideService(ProjectApprovalPrompt, context.projectApprovalPrompt),
    Effect.provideService(ProjectApprovalRootPin, pin),
    Effect.provideService(PendingProjectApprovals, context.heldProjectApprovals),
    Effect.provide(Layer.merge(processRunnerLayer, projectPluginServices(paths, context))),
  );
  // A preview saves no approval, and a fork only remembers it, so they take no lock.
  if (
    !routing &&
    context.heldProjectApprovals === undefined &&
    context.projectApprovalPrompt?.dryRun === undefined
  ) {
    const { withUserDataInUse } = yield* Effect.promise(() => import("./command-in-use"));
    return { ...reviewed, pluginsApproved: yield* withUserDataInUse(admission, context) };
  }
  return { ...reviewed, pluginsApproved: yield* admission };
});

/** The project that a scratch app forks from. One that can't be forked is left for the command to report. */
export const reviewedForkRoot = (path: string, omitLocalOverrides: boolean, context: CliInvocationContext) =>
  admitScratchFork(context.cwd, path, omitLocalOverrides).pipe(
    Effect.map(({ root }) => root),
    Effect.provide(
      Layer.merge(fileSystemLayer, Layer.succeed(PathsService, PathsService.of(makeLandoPaths(context)))),
    ),
    Effect.orElseSucceed(() => undefined),
  );
