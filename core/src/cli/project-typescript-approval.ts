import { existsSync } from "node:fs";
import { configRootFailure } from "@lando/engine/config/roots";
import {
  type PendingApprovals,
  ProjectApprovalRootPin,
  ProjectApprovalWrites,
  ReserveProjectApprovalPrompt,
  confirmProjectHostApproval,
  missingProjectApproval,
  pinProjectApprovalRoot,
  saveHeldProjectApprovals,
  verifyNativeProjectRootPin,
  withProjectApprovalTransaction,
} from "@lando/engine/project-approval/authorize";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { PendingProjectApprovals } from "@lando/engine/project-approval/store";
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
    Effect.provideService(ProjectApprovalWrites, context.observeProjectApprovalWrite),
    Effect.provide(layerAt(makeLandoPaths(context).roots, { writer: CORE_VERSION })),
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
  const explicit = globals.includes("--trust-project");
  if (files.length === 0 && !explicit) return { pin, root, explicit };
  const output = preCommandOutputMode({
    argv: globals,
    env: context.env,
    configRenderer: input.configRenderer,
  });
  const nonInteractive =
    input.dispatcherGlobals === undefined ||
    !projectApprovalPromptEligible(output, split?.command.argv ?? []);
  const interaction =
    (!nonInteractive && getInteractionServiceOverride()) ||
    makeInteractionService({ defaultMode: nonInteractive ? "non-interactive" : "auto" });
  const typeScript = admitProjectTypeScript(root, files, (request) =>
    explicit
      ? Effect.succeed(true)
      : confirmProjectHostApproval(request).pipe(Effect.provideService(InteractionService, interaction)),
  );
  const roots = (globalPaths ?? makeLandoPaths(context)).roots;
  yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      yield* typeScript;
      if (explicit && !input.targetGlobalLandofile)
        yield* admitProjectScripts(root, () => Effect.succeed(true));
    }),
  ).pipe(
    Effect.provideService(ProjectApprovalRootPin, pin),
    Effect.provideService(PendingProjectApprovals, context.heldProjectApprovals),
    Effect.provideService(ReserveProjectApprovalPrompt, context.reserveProjectApprovalPrompt),
    Effect.provideService(ProjectApprovalWrites, context.observeProjectApprovalWrite),
    Effect.provide(Layer.merge(processRunnerLayer, layerAt(roots, { writer: CORE_VERSION }))),
  );
  return { pin, root, explicit };
});
