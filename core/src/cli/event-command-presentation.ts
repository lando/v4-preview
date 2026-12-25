import { resolveRouterDefaultDomain } from "@lando/engine/config/router-default-domain";
import type { ExecutableCommandInput } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import type { EventCommandTarget } from "./event-command-target";
import { renderBuiltInHumanResult, renderPluginHumanResult } from "./human-result-render";
import { DEFAULT_RENDERER_MODE, isRendererMode } from "./renderer-selection";
import { ResultTerminal } from "./result-terminal";

/** A completed event command whose human result the step prints. */
export interface EventCommandPresentation {
  readonly target: EventCommandTarget;
  readonly input: ExecutableCommandInput;
  readonly value: unknown;
  readonly exitCode: number;
  /** The step's redaction tokens followed by the result's own. */
  readonly redactionTokens: ReadonlyArray<string>;
}

/** Writes a completed event command's human result through the step's renderer. */
export const presentEventCommandResult = Effect.fnUntraced(function* (
  presentation: EventCommandPresentation,
) {
  const { target, input, value, exitCode, redactionTokens } = presentation;
  const sourceEnv = (yield* CliInvocation).env;
  switch (target.kind) {
    case "built-in": {
      if (target.spec.render === undefined) return;
      const outputRenderer = yield* Renderer;
      const write = yield* renderBuiltInHumanResult({
        value,
        resultSchema: target.spec.resultSchema,
        render: (result, ctx) => target.spec.render?.(result, input, ctx),
        renderContext: {
          mode: isRendererMode(outputRenderer.id) ? outputRenderer.id : DEFAULT_RENDERER_MODE,
          format: "text",
          ...(yield* ResultTerminal),
        },
        sourceEnv,
        redactionTokens,
        routerDefaultDomain: yield* resolveRouterDefaultDomain,
      });
      if (write === undefined) return;
      if (write.channel === "document") {
        const opts =
          write.leadingNewline === true || write.plain !== undefined
            ? {
                ...(write.leadingNewline === true ? { leadingNewline: true } : {}),
                ...(write.plain === undefined ? {} : { plain: write.plain }),
              }
            : undefined;
        yield* outputRenderer.output.document(write.doc, opts);
      } else if (write.channel === "stdout") {
        yield* outputRenderer.output.stdout(write.text);
      }
      return;
    }
    case "plugin":
      return yield* renderPluginHumanResult({
        spec: target.spec,
        commandInput: input,
        value,
        exitCode,
        sourceEnv,
        redactionTokens,
      });
    case "tooling":
      return;
    default:
      return target satisfies never;
  }
});
