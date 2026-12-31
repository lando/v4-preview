import { existsSync } from "node:fs";
import { configRootFailure } from "@lando/engine/config/roots";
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
import { admitProjectTypeScript } from "@lando/engine/project-approval/typescript";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { CORE_VERSION } from "@lando/engine/version";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { currentDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeLandoPaths } from "@lando/paths";
import { InteractionService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer, Result } from "effect";
import { makeInteractionService } from "../interaction/service.ts";
import { getInteractionServiceOverride } from "../interaction/testing-override.ts";
import type { CliInvocationContext } from "../runtime/invocation-context.ts";
import { preCommandOutputMode, staticDispatcherSplit } from "./failure-output.ts";
import type { InvocationHead } from "./invocation-parse.ts";
import { projectApprovalPromptEligible } from "./project-approval-interaction.ts";

/** Save what routing held, once the command it is for is known. */
export const saveRoutedProjectApprovals = (held: PendingApprovals, context: CliInvocationContext) =>
  saveHeldProjectApprovals(held).pipe(
    Effect.provideService(ProjectApprovalRootPin, context.projectApprovalRootPin),
    Effect.provide(
      layerAt(makeLandoPaths(context).roots, { writer: CORE_VERSION }, context.privateFileAccess),
    ),
  );

/** Native routing can read TypeScript while resolving aliases, even for help. */
export const requireNativeProjectTypeScriptApproval = Effect.fnUntraced(function* (input: {
  readonly argv: readonly string[];
  readonly head: InvocationHead;
  readonly context: CliInvocationContext;
  readonly configRenderer: string | undefined;
  readonly dispatcherGlobals?: readonly string[];
  readonly targetGlobalLandofile?: true;
}) {
  const { argv, head, context } = input;
  const globalPaths = input.targetGlobalLandofile ? makeLandoPaths(context) : undefined;
  const found = globalPaths
    ? { kind: "found" as const, directory: globalPaths.globalAppRoot }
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
        (!input.targetGlobalLandofile && context.projectApprovalRootPin) ||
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
  const trustedScripts =
    explicit && context.heldProjectApprovals !== undefined ? yield* projectScriptDigests(root) : undefined;
  const reviewed = { pin, root, explicit, trustedScripts };
  if (files.length === 0) return reviewed;
  const output = preCommandOutputMode({
    argv: globals,
    env: context.env,
    configRenderer: input.configRenderer,
  });
  const nonInteractive =
    context.heldProjectApprovals !== undefined ||
    !projectApprovalPromptEligible(output, split?.command.argv ?? []);
  const interaction =
    (!nonInteractive && getInteractionServiceOverride()) ||
    makeInteractionService({ defaultMode: nonInteractive ? "non-interactive" : "auto" });
  const roots = (globalPaths ?? makeLandoPaths(context)).roots;
  const admission = admitProjectTypeScript(root, files, (request) =>
    explicit
      ? Effect.succeed(true)
      : confirmProjectHostApproval(request).pipe(Effect.provideService(InteractionService, interaction)),
  ).pipe(
    Effect.provideService(ProjectApprovalPrompt, context.projectApprovalPrompt),
    Effect.provideService(ProjectApprovalRootPin, pin),
    Effect.provideService(PendingProjectApprovals, context.heldProjectApprovals),
    Effect.provide(
      Layer.merge(processRunnerLayer, layerAt(roots, { writer: CORE_VERSION }, context.privateFileAccess)),
    ),
  );
  // A preview saves no approval, so it takes no lock.
  if (
    context.heldProjectApprovals === undefined &&
    input.dispatcherGlobals !== undefined &&
    context.projectApprovalPrompt?.dryRun === undefined
  ) {
    const { withUserDataInUse } = yield* Effect.promise(() => import("./command-in-use"));
    yield* withUserDataInUse(admission, context);
  } else {
    yield* admission;
  }
  return reviewed;
});
