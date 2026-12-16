import { admitProjectTypeScript } from "@lando/engine/project-approval/typescript";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { CORE_VERSION } from "@lando/engine/version";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { currentDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeLandoPaths } from "@lando/paths";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer, Result } from "effect";
import { makeInteractionService } from "../interaction/service.ts";
import type { CliInvocationContext } from "../runtime/invocation-context.ts";
import { preCommandOutputMode, staticDispatcherSplit } from "./failure-output.ts";
import type { InvocationHead } from "./invocation-parse.ts";
import { confirmThroughInteraction } from "./require-confirmation.ts";

/** Native routing can read TypeScript while resolving aliases, even for help. */
export const requireNativeProjectTypeScriptApproval = Effect.fnUntraced(function* (input: {
  readonly argv: readonly string[];
  readonly head: InvocationHead;
  readonly context: CliInvocationContext;
  readonly configRenderer: string | undefined;
}) {
  const { argv, head, context } = input;
  const discovery = currentDiscoveryOperation();
  if (discovery === undefined) return;
  const found = yield* Effect.promise(() => discovery.resolver.resolve(context.cwd));
  if (found.kind !== "found") return;
  const selection = yield* Effect.result(presentLandofileLayers(found.directory));
  // The layer reader handles conflicting forms before invoking any evaluator.
  if (Result.isFailure(selection)) return;
  const layers = selection.success;
  const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
  if (files.length === 0) return;
  const split = staticDispatcherSplit(argv, head);
  const globals = split?.globals ?? head.headGlobals;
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
  yield* admitProjectTypeScript(found.directory, files, ({ items }) =>
    globals.includes("--trust-project")
      ? Effect.succeed(true)
      : confirmThroughInteraction(
          interaction,
          [
            "Allow this project's TypeScript configuration to run on the host?",
            ...items.map(({ file }) => `  ${escapeDiagnosticText(file)}`),
          ].join("\n"),
        ).pipe(Effect.map((answer) => answer === "accepted")),
  ).pipe(Effect.provide(Layer.merge(processRunnerLayer, layerAt(paths.roots, { writer: CORE_VERSION }))));
});
