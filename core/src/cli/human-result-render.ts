/**
 * Shared human result presentation for both direct commands and event steps.
 *
 * Every built-in or plugin human result goes through the same terminal planning:
 * schema type-side structural redaction first, then component-by-component
 * diagnostic report composition (never rescanned), decorated TTY rendering
 * when ANSI escapes are present, or the bounded line-stream pass for plain text.
 */

import { redactLineText } from "@lando/redaction/line-stream";
import { createLiveChannel } from "@lando/redaction/live-channel";
import { RedactionService, createPayloadValues, createStandaloneRedactor } from "@lando/redaction/service";
import type { FormatSummaryOptions } from "@lando/renderer/summary";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import type { ExecutableCommandInput, ExecutableCommandSpec } from "@lando/sdk/plugins";
import { streamStyle } from "@lando/sdk/renderer";
import type { ColorMode } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Renderer } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import type { DiagnosticReport, RenderedResult } from "./diagnostic-report";
import type { ResultFormat } from "./format-flags";
import type { RendererMode } from "./renderer-selection";

const ESC = "\u001b";

/** The terminal facts a human result renderer paints for. */
export interface RenderContext {
  readonly mode: RendererMode;
  readonly format: ResultFormat;
  readonly columns: number | undefined;
  readonly isTTY: boolean;
  readonly proxyDefaultDomain?: string;
  readonly colorMode: ColorMode;
  /** Exact-value redactor for summary fields; apply before paint, never after. */
  readonly redact?: (text: string) => string;
}

export const isDecoratedContext = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" && streamStyle(ctx.isTTY, ctx.colorMode).styled;

/**
 * OSC 8 wraps existing labels only in the default `lando` renderer on a TTY
 * whose color mode is not `never`. `--renderer=plain` advertises
 * `color: false`, so it stays escape-free.
 */
export const contextAllowsHyperlinks = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" && ctx.isTTY && ctx.colorMode !== "never";

/** Columns + before-paint redactor for {@link formatSummary}. */
export const summaryPaintOptions = (ctx?: RenderContext): FormatSummaryOptions => ({
  color: ctx === undefined || streamStyle(ctx.isTTY, ctx.colorMode).color,
  hyperlinks: contextAllowsHyperlinks(ctx),
  ...(ctx?.columns === undefined ? {} : { columns: ctx.columns }),
  ...(ctx?.redact === undefined ? {} : { redact: ctx.redact }),
});

const resolveRedactionScope = Effect.fnUntraced(function* (input: {
  readonly redaction?: RedactionService["Service"] | undefined;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
}) {
  const scoped = { sourceEnv: input.sourceEnv, redactionTokens: input.redactionTokens };
  const serviceOption = yield* Effect.serviceOption(RedactionService);
  const service = input.redaction ?? (serviceOption._tag === "Some" ? serviceOption.value : undefined);
  if (service !== undefined) {
    return {
      redactor: yield* service.forProfile("secrets", scoped),
      payloadValues: yield* service.payloadValues(scoped),
    };
  }
  return {
    redactor: createStandaloneRedactor("secrets", scoped),
    payloadValues: createPayloadValues([], scoped),
  };
});

/**
 * Plans and redacts one built-in command's human result text. Used identically by
 * top-level command presentation and event-step command presentation.
 */
export const renderBuiltInHumanResult = Effect.fnUntraced(function* <A>(input: {
  readonly redaction?: RedactionService["Service"] | undefined;
  readonly value: A;
  readonly resultSchema: Schema.Codec<unknown, unknown>;
  readonly render: ((value: A, ctx: RenderContext) => RenderedResult) | undefined;
  readonly renderContext: RenderContext;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
  readonly proxyDefaultDomain?: string | undefined;
  readonly onRedactor?: ((redactor: Redactor) => void) | undefined;
}) {
  const scope = yield* resolveRedactionScope({
    redaction: input.redaction,
    sourceEnv: input.sourceEnv,
    redactionTokens: input.redactionTokens,
  });
  const { redactor } = scope;
  input.onRedactor?.(redactor);
  const paintContext: RenderContext = {
    ...input.renderContext,
    ...(input.proxyDefaultDomain === undefined ? {} : { proxyDefaultDomain: input.proxyDefaultDomain }),
    redact: (text) => redactor.redactString(text),
  };
  // The decoded value takes the type-side policy, so text and machine output apply one
  // secret-named-field rule. Plain text joins a result's line fragments into one stream, so it
  // leaves an unterminated construct open for the line-stream to hold. Painted output keeps
  // complete-text values, because rewriting an already-styled string can splice `[redacted]`
  // into CSI parameters.
  const renderWith = (policy: Pick<Redactor, "redactString">) =>
    input.render?.(
      redactValueWithPolicy(policy, structuralRedaction(input.resultSchema, "type"), input.value) as A,
      paintContext,
    );
  // A diagnostic report masks each component as complete text and is not rescanned: the
  // line-stream would read `<path>: <message>` under a secret-named key as a secret.
  const composeReport = (report: DiagnosticReport) => {
    const text = report.compose(redactor.redactString);
    return text.length === 0 ? undefined : text;
  };
  if (isDecoratedContext(paintContext)) {
    const painted = renderWith(redactor);
    if (painted === undefined) return undefined;
    if (typeof painted !== "string") return composeReport(painted);
    if (painted.length === 0) return undefined;
    if (painted.includes(ESC)) return painted;
    // A command that prints plain text on a styled stdout gets the plain-text redaction too.
  }
  const rendered = renderWith({ redactString: redactor.redactPrefix });
  if (rendered === undefined) return undefined;
  if (typeof rendered !== "string") return composeReport(rendered);
  if (rendered.length === 0) return undefined;
  // A rendered result can carry process output, so plain text gets the same value layer
  // and line-stream as live output instead of one whole-string pass.
  return redactLineText(scope, rendered);
});

/**
 * Runs a plugin command's human `render` hook under the same schema type-side
 * redaction policy and bounded line-stream pass as direct built-in results.
 */
export const renderPluginHumanResult = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly spec: Pick<ExecutableCommandSpec<A, E, R>, "render"> & {
    readonly resultSchema?: Schema.Codec<A, unknown>;
  };
  readonly commandInput: ExecutableCommandInput;
  readonly value: A;
  readonly exitCode: number;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
}) {
  if (input.spec.render === undefined) return;
  const renderer = yield* Renderer;
  const scope = yield* resolveRedactionScope({
    sourceEnv: input.sourceEnv,
    redactionTokens: input.redactionTokens,
  });
  const { redactor } = scope;
  const safeResult = redactValueWithPolicy(
    { redactString: redactor.redactPrefix },
    structuralRedaction(input.spec.resultSchema ?? Schema.Unknown, "type"),
    input.value,
  ) as A;
  const channel = (write: typeof renderer.output.stdout) => {
    const live = createLiveChannel({
      kind: "bytes",
      redactor: scope.redactor,
      payloadValues: scope.payloadValues,
      // Keep each cut piece within the line-hold's 16 KiB suppression bound so
      // an overlong continuation never exceeds the bound on its first fragment.
      maxPieceBytes: 16 * 1024,
    });
    const encoder = new TextEncoder();
    const drain = Effect.whileLoop({
      while: () => live.queue.length > 0,
      body: () => {
        const next = live.queue[0];
        if (next === undefined) return Effect.void;
        return write(next.chunk).pipe(Effect.tap(() => Effect.sync(() => live.shift())));
      },
      step: () => undefined,
    });
    return {
      flush: Effect.suspend(() => {
        live.end();
        return drain;
      }),
      write: (chunk: string | Uint8Array) =>
        Effect.suspend(() => {
          const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk.slice();
          if (bytes.byteLength === 0) return Effect.void;
          live.feed(bytes);
          return drain;
        }),
    };
  };
  const stdout = channel(renderer.output.stdout);
  const stderr = channel(renderer.output.stderr);
  const flushAll = stdout.flush.pipe(Effect.ensuring(stderr.flush));
  return yield* input.spec
    .render({
      input: input.commandInput,
      result: safeResult,
      stdout: "",
      stderr: "",
      exitCode: input.exitCode,
    })
    .pipe(
      Effect.provideService(Renderer, {
        ...renderer,
        message: {
          info: (body) => renderer.message.info(redactLineText(scope, body)),
          warn: (body) => renderer.message.warn(redactLineText(scope, body)),
          error: (body, remediation) =>
            renderer.message.error(
              redactLineText(scope, body),
              remediation === undefined ? undefined : redactLineText(scope, remediation),
            ),
        },
        output: { stdout: stdout.write, stderr: stderr.write },
      }),
      Effect.ensuring(flushAll),
    );
});
