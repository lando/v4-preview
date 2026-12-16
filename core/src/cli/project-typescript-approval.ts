import {
  ProjectApprovalRootPin,
  ProjectApprovalWrites,
  ReserveProjectApprovalPrompt,
  confirmProjectHostApproval,
  missingProjectApproval,
  pinProjectApprovalRoot,
  withProjectApprovalTransaction,
} from "@lando/engine/project-approval/authorize";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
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
import type { CliInvocationContext } from "../runtime/invocation-context.ts";
import { preCommandOutputMode, staticDispatcherSplit } from "./failure-output.ts";
import type { InvocationHead } from "./invocation-parse.ts";

/** Native routing can read TypeScript while resolving aliases, even for help. */
export const requireNativeProjectTypeScriptApproval = Effect.fnUntraced(function* (input: {
  readonly argv: readonly string[];
  readonly head: InvocationHead;
  readonly context: CliInvocationContext;
  readonly configRenderer: string | undefined;
  readonly dispatcherGlobals?: readonly string[];
}) {
  const { argv, head, context } = input;
  const discovery = currentDiscoveryOperation();
  if (discovery === undefined) return;
  const found = yield* Effect.promise(() => discovery.resolver.resolve(context.cwd));
  if (found.kind !== "found") return;
  const pin = yield* Effect.tryPromise({
    try: async () => {
      const existing = context.projectApprovalRootPin;
      if (existing === undefined) return pinProjectApprovalRoot(found.directory);
      const observed = await pinProjectApprovalRoot(found.directory);
      if (observed.root !== existing.root || !(await existing.verify()))
        throw new Error("Project root changed");
      return existing;
    },
    catch: () =>
      missingProjectApproval(found.directory, [{ kind: "project-root", file: found.directory, path: [] }]),
  });
  const selection = yield* Effect.result(presentLandofileLayers(pin.root));
  // The layer reader handles conflicting forms before invoking any evaluator.
  if (Result.isFailure(selection)) return;
  const layers = selection.success;
  const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
  const split = staticDispatcherSplit(argv, head);
  const globals = input.dispatcherGlobals ?? split?.globals ?? head.headGlobals;
  const explicit = globals.includes("--trust-project");
  if (files.length === 0 && !explicit) return { pin, explicit };
  const output = preCommandOutputMode({
    argv: globals,
    env: context.env,
    configRenderer: input.configRenderer,
  });
  const nonInteractive =
    output.rendererMode === "json" ||
    output.resultFormat !== "text" ||
    split?.command.argv.includes("--no-interactive") === true;
  const interaction = makeInteractionService({ defaultMode: nonInteractive ? "non-interactive" : "auto" });
  const paths = makeLandoPaths(context);
  const typeScript = admitProjectTypeScript(pin.root, files, (request) =>
    explicit
      ? Effect.succeed(true)
      : confirmProjectHostApproval(request).pipe(
          Effect.provideService(InteractionService, interaction),
          Effect.provideService(ReserveProjectApprovalPrompt, context.reserveProjectApprovalPrompt),
        ),
  );
  yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      yield* typeScript;
      if (explicit) yield* admitProjectScripts(pin.root, () => Effect.succeed(true));
    }),
  ).pipe(
    Effect.provideService(ProjectApprovalRootPin, pin),
    Effect.provideService(ProjectApprovalWrites, explicit ? context.observeProjectApprovalWrite : undefined),
    Effect.provide(Layer.merge(processRunnerLayer, layerAt(paths.roots, { writer: CORE_VERSION }))),
  );
  return { pin, explicit };
});
