/**
 * Shared human result presentation for both direct commands and event steps.
 *
 * Every built-in or plugin human result goes through the same terminal planning:
 * schema type-side structural redaction first, then component-by-component
 * diagnostic report or result document composition (never rescanned), decorated TTY rendering
 * when ANSI escapes are present, or the bounded line-stream pass for plain text.
 */

import { redactLineText } from "@lando/redaction/line-stream";
import { createLiveChannel } from "@lando/redaction/live-channel";
import { RedactionService, createPayloadValues, createStandaloneRedactor } from "@lando/redaction/service";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import type { ExecutableCommandInput, ExecutableCommandSpec } from "@lando/sdk/plugins";
import { type Redactor, findOpenSecretConstruct, maskOpenSecretConstruct } from "@lando/sdk/secrets";
import { Renderer } from "@lando/sdk/services";
import { redactUiDocument } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import type { DiagnosticReport, RenderedResult, ResultDocument, ResultUiDocument } from "./diagnostic-report";
import { documentWrite, resultLine } from "./terminal-document";
import { type RenderContext, type UiDocumentResult, isDecoratedContext } from "./ui-render";

const ESC = "\u001b";

const resolveRedactionScope = Effect.fnUntraced(function* (input: {
  readonly redaction?: RedactionService["Service"] | undefined;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
}) {
  const scoped = { hostEnv: input.hostEnv, redactionTokens: input.redactionTokens };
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
 * Masks one field of a result whose plain text the line stream reads again as a
 * whole. A construct the field leaves open stays as written for the stream to
 * close, unless the masks before it would keep the stream from finding it.
 */
const fieldRedaction =
  (redactor: Redactor) =>
  (field: string): string => {
    const { text, open } = redactor.redactPrefix(field);
    if (open === undefined || findOpenSecretConstruct(text)?.start === open.start) return text;
    return maskOpenSecretConstruct(text, open);
  };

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
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
  readonly routerDefaultDomain?: string | undefined;
  readonly onRedactor?: ((redactor: Redactor) => void) | undefined;
}) {
  const scope = yield* resolveRedactionScope({
    redaction: input.redaction,
    hostEnv: input.hostEnv,
    redactionTokens: input.redactionTokens,
  });
  const { redactor } = scope;
  input.onRedactor?.(redactor);
  const paintContext: RenderContext = {
    ...input.renderContext,
    ...(input.routerDefaultDomain === undefined ? {} : { routerDefaultDomain: input.routerDefaultDomain }),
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
  const maskedResult = Effect.suspend(() =>
    Effect.orDie(Schema.encodeUnknownEffect(input.resultSchema)(input.value)),
  ).pipe(
    Effect.map((encoded) =>
      redactValueWithPolicy(redactor, structuralRedaction(input.resultSchema), encoded),
    ),
  );
  const serialize = (document: ResultDocument) =>
    maskedResult.pipe(Effect.map((result) => document.serialize(result, redactor.redactString)));
  const compose = Effect.fnUntraced(function* (composed: DiagnosticReport | ResultDocument) {
    if (composed._tag === "ResultDocument" && composed.doc !== undefined)
      return documentWrite(composed.doc(yield* maskedResult, redactor.redactString), {
        plain: yield* serialize(composed),
      });
    const text =
      composed._tag === "DiagnosticReport"
        ? composed.compose(redactor.redactString)
        : yield* serialize(composed);
    return text.length === 0 ? undefined : resultLine(text);
  });
  const plainText = Effect.fnUntraced(function* ({ plain }: UiDocumentResult | ResultUiDocument) {
    if (plain === undefined) return undefined;
    if (typeof plain === "object") return yield* serialize(plain);
    return redactLineText(scope, typeof plain === "function" ? plain() : plain);
  });
  const resolveDocument = Effect.fnUntraced(function* (result: UiDocumentResult | ResultUiDocument) {
    return documentWrite(redactUiDocument(result.doc, redactor.redactString), {
      leadingNewline: result.leadingNewline,
      plain: yield* plainText(result),
    });
  });
  if (isDecoratedContext(paintContext)) {
    const painted = renderWith(redactor);
    if (painted === undefined) return undefined;
    if (typeof painted === "string") {
      if (painted.length === 0) return undefined;
      if (painted.includes(ESC)) return resultLine(painted);
    } else if (painted._tag !== "UiDocument") {
      return yield* compose(painted);
    }
    // A declarative UiDocument or plain string falls through to the prefix-preserving pass so
    // open multiline secret constructs stay intact for redactUiDocument / redactLineText.
  }
  const rendered = renderWith({ redactString: fieldRedaction(redactor) });
  if (rendered === undefined) return undefined;
  if (typeof rendered !== "string") {
    return rendered._tag === "UiDocument" ? yield* resolveDocument(rendered) : yield* compose(rendered);
  }
  if (rendered.length === 0) return undefined;
  // A rendered result can carry process output, so plain text gets the same value layer
  // and line-stream as live output instead of one whole-string pass.
  return resultLine(redactLineText(scope, rendered));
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
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly redactionTokens: ReadonlyArray<string>;
}) {
  if (input.spec.render === undefined) return;
  const renderer = yield* Renderer;
  const scope = yield* resolveRedactionScope({
    hostEnv: input.hostEnv,
    redactionTokens: input.redactionTokens,
  });
  const { redactor } = scope;
  const safeResult = redactValueWithPolicy(
    { redactString: fieldRedaction(redactor) },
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
        output: {
          stdout: stdout.write,
          stderr: stderr.write,
          document: (doc, docOptions) =>
            (docOptions?.channel === "stderr" ? stderr.flush : stdout.flush).pipe(
              Effect.andThen(
                renderer.output.document(
                  redactUiDocument(doc, redactor.redactString),
                  docOptions?.plain === undefined
                    ? docOptions
                    : { ...docOptions, plain: redactLineText(scope, docOptions.plain) },
                ),
              ),
            ),
        },
      }),
      Effect.ensuring(flushAll),
    );
});
