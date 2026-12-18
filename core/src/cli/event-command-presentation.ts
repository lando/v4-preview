import { resolveProxyDefaultDomain } from "@lando/engine/config/proxy-default-domain";
import { RedactionService } from "@lando/redaction/service";
import type { ExecutableCommandInput } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import type { EventCommandTarget } from "./event-command-target";
import { withRedactedRenderer } from "./redacted-renderer";
import { type RenderContext, isDecoratedContext } from "./renderer-boundary";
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
  switch (target.kind) {
    case "built-in": {
      if (target.spec.render === undefined) return;
      const outputRenderer = yield* Renderer;
      const ctx: RenderContext = {
        mode: isRendererMode(outputRenderer.id) ? outputRenderer.id : DEFAULT_RENDERER_MODE,
        format: "text",
        ...(yield* ResultTerminal),
        proxyDefaultDomain: yield* resolveProxyDefaultDomain,
      };
      const rendered = target.spec.render(value, input, ctx);
      if (rendered === undefined) return;
      if (typeof rendered !== "string") {
        if (rendered._tag === "UiDocument") {
          if (isDecoratedContext(ctx) || rendered.plain === undefined) {
            return yield* withRedactedRenderer(
              Effect.flatMap(Renderer, (current) =>
                current.output.document(
                  rendered.doc,
                  rendered.leadingNewline === true ? { leadingNewline: true } : undefined,
                ),
              ),
              { redactionTokens },
            );
          }
          const plain = typeof rendered.plain === "function" ? rendered.plain() : rendered.plain;
          if (plain.length === 0) return;
          return yield* withRedactedRenderer(
            Effect.flatMap(Renderer, (current) => current.output.stdout(`${plain}\n`)),
            { redactionTokens },
          );
        }
        // A diagnostic report masks each component as complete text and is not rescanned.
        const redactor = yield* (yield* RedactionService).forProfile("secrets", {
          sourceEnv: (yield* CliInvocation).env,
          redactionTokens,
        });
        const report = rendered.compose(redactor.redactString);
        if (report.length > 0) yield* outputRenderer.output.stdout(`${report}\n`);
        return;
      }
      if (rendered.length === 0) return;
      return yield* withRedactedRenderer(
        Effect.flatMap(Renderer, (current) => current.output.stdout(`${rendered}\n`)),
        { redactionTokens },
      );
    }
    case "plugin":
      if (target.spec.render === undefined) return;
      return yield* withRedactedRenderer(
        target.spec.render({ input, result: value, stdout: "", stderr: "", exitCode }),
        { redactionTokens },
      );
    case "tooling":
      return;
    default:
      return target satisfies never;
  }
});
