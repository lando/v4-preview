import { createAttributedPayload } from "@lando/redaction/attributed-payload";
import { RedactionService } from "@lando/redaction/service";
import { RendererHost } from "@lando/renderer/io";
import { Renderer, StreamFrameSink, type StreamFrameSinkShape } from "@lando/sdk/services";
import { redactUiDocument } from "@lando/sdk/ui";
import { Context, Effect, Fiber } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { PromptDelivery, makePromptDelivery } from "./prompt-delivery";
import {
  type RunOutputDestination,
  type RunOutputMasking,
  type RunOutputRoute,
  machineRunOutput,
} from "./run-output-machine";
import { makeRunOutputQueue, runOutputSize } from "./run-output-queue";

type Channel = "stdout" | "stderr";
type Render = Renderer["Service"];
type Source = { readonly channel: Channel; readonly kind: "text" | "bytes" };
type Run = { readonly source: Source; readonly parts: [Uint8Array, ...Uint8Array[]] };

const sources = {
  stdout: { text: { channel: "stdout", kind: "text" }, bytes: { channel: "stdout", kind: "bytes" } },
  stderr: { text: { channel: "stderr", kind: "text" }, bytes: { channel: "stderr", kind: "bytes" } },
} as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const joinedBytes = (parts: Readonly<Run["parts"]>): Uint8Array => {
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
};

const withPayloadMasking = (
  destination: RunOutputDestination,
  values: RunOutputMasking["values"],
  mode: "merged" | "per-fd",
): RunOutputDestination => {
  const runs: Run[] = [];
  const onRelease = (source: Source, bytes: Uint8Array) => {
    const last = runs.at(-1);
    if (last?.source === source) last.parts.push(bytes);
    else runs.push({ source, parts: [bytes] });
  };
  const stdout = createAttributedPayload(values, onRelease);
  const stderr = mode === "merged" ? stdout : createAttributedPayload(values, onRelease);
  const streams = { stdout, stderr };
  const deliver = Effect.suspend(() =>
    Effect.forEach(runs.splice(0), ({ source, parts }) => destination.payload(source, joinedBytes(parts)), {
      discard: true,
    }),
  );
  return {
    ...destination,
    payload: (source, bytes) =>
      Effect.sync(() => streams[source.channel].write(source, bytes)).pipe(Effect.andThen(deliver)),
    barrier: (channel) =>
      Effect.sync(() => streams[channel].barrier()).pipe(
        Effect.andThen(deliver),
        Effect.andThen(destination.barrier(channel)),
      ),
    end: Effect.sync(() => {
      stdout.flush();
      if (stderr !== stdout) stderr.flush();
    }).pipe(Effect.andThen(deliver), Effect.ensuring(destination.end)),
  };
};

const terminalDestination = (
  output: Render["output"],
  { redactString }: RunOutputMasking["redactor"],
): RunOutputDestination => ({
  payload: ({ channel, kind }, bytes) => output[channel](kind === "text" ? decoder.decode(bytes) : bytes),
  barrier: () => Effect.void,
  document: (doc, options) =>
    output.document(
      redactUiDocument(doc, redactString),
      options?.plain === undefined ? options : { ...options, plain: redactString(options.plain) },
    ),
  end: Effect.void,
});

interface Owner {
  readonly renderer: Render;
  readonly nativeSink: StreamFrameSinkShape | undefined;
  readonly base: Render;
  readonly gate: ReturnType<typeof makePromptDelivery>;
  readonly intervene: Effect.Effect<void>;
  readonly redaction: RedactionService["Service"];
  readonly end: Effect.Effect<void>;
}

interface NativeRunOutput {
  readonly sink: StreamFrameSinkShape;
  readonly discardNativeTail: Effect.Effect<void>;
}

const RunOutput = Context.Reference<Owner | undefined>("@lando/core/RunOutput", {
  defaultValue: () => undefined,
});

const makeOwner = Effect.fnUntraced(function* (route: RunOutputRoute, native: NativeRunOutput | undefined) {
  const renderer = yield* Renderer;
  const gate = (yield* PromptDelivery) ?? makePromptDelivery();
  const redaction = yield* RedactionService;
  const options = { sourceEnv: (yield* CliInvocation).env };
  const host = yield* RendererHost;
  const values = yield* redaction.payloadValues(options);
  const redactor = yield* redaction.forProfile("secrets", options);
  const { redactString } = redactor;
  const terminal = terminalDestination(renderer.output, redactor);
  const sameTerminal = host?.io.isTTY === true && host.io.stdoutIsTTY === true;
  const downstream =
    route.kind === "human"
      ? sameTerminal
        ? terminal
        : withPayloadMasking(terminal, values, "per-fd")
      : machineRunOutput(route, { values, redactor });
  const destination = withPayloadMasking(downstream, values, "merged");
  const intervene = destination.barrier("stderr").pipe(Effect.andThen(destination.barrier("stdout")));
  const { submit, end } = yield* makeRunOutputQueue(gate, {
    end: destination.end,
    truncated: (route.kind === "envelope"
      ? intervene.pipe(Effect.andThen(Effect.sync(route.markTruncated)))
      : intervene
    ).pipe(Effect.andThen(native?.discardNativeTail ?? Effect.void)),
  });
  const payload = (channel: Channel) => (chunk: string | Uint8Array) =>
    Effect.suspend(() =>
      submit(
        () => runOutputSize(chunk),
        () =>
          typeof chunk === "string"
            ? destination.payload(sources[channel].text, encoder.encode(chunk))
            : destination.payload(sources[channel].bytes, new Uint8Array(chunk)),
      ),
    );
  const around = <E>(channel: Channel, content: unknown, write: () => Effect.Effect<void, E>) =>
    Effect.suspend(() =>
      submit(
        () => runOutputSize(content),
        () => destination.barrier(channel).pipe(Effect.andThen(Effect.suspend(write))),
      ),
    );

  return {
    redaction,
    nativeSink:
      native === undefined
        ? undefined
        : StreamFrameSink.of({
            emit: (frame) =>
              Effect.suspend(() =>
                submit(
                  () => runOutputSize(frame),
                  () =>
                    native.sink.emit(
                      frame.kind === "bytes" && typeof frame.chunk !== "string"
                        ? { ...frame, chunk: new Uint8Array(frame.chunk) }
                        : { ...frame },
                    ),
                ),
              ),
          }),
    base: renderer,
    gate,
    intervene,
    renderer: Renderer.of({
      id: renderer.id,
      get capabilities() {
        return renderer.capabilities;
      },
      message: {
        info: (body) => around("stderr", body, () => renderer.message.info(redactString(body))),
        warn: (body) => around("stderr", body, () => renderer.message.warn(redactString(body))),
        error: (body, remediation) =>
          around("stderr", [body, remediation], () =>
            renderer.message.error(
              redactString(body),
              remediation === undefined ? undefined : redactString(remediation),
            ),
          ),
      },
      output: {
        stdout: payload("stdout"),
        stderr: payload("stderr"),
        document: (doc, options) =>
          around(options?.channel ?? "stdout", [doc, options], () => destination.document(doc, options)),
      },
    }),
    end,
  } satisfies Owner;
});

export const withPromptOutput = <A, E, R>(
  use: (
    output: { readonly base: Render; readonly intervene: Effect.Effect<void> } | undefined,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(RunOutput, (owner) => (owner === undefined ? use(undefined) : owner.gate.lease(use(owner))));

/** Join the run and its child fibers, including their finalizers, before ending the owner. */
const ownRunOutput = <A, E, R>(
  use: (owner: Owner) => Effect.Effect<A, E, R>,
  route: RunOutputRoute,
  native?: NativeRunOutput,
) =>
  Effect.gen(function* () {
    const owner = yield* makeOwner(route, native);
    const producers = use(owner).pipe(Effect.provideService(RunOutput, owner), Effect.scoped);
    return yield* Effect.forkScoped(producers, { startImmediately: true }).pipe(
      Effect.flatMap(Fiber.join),
      Effect.scoped,
      Effect.ensuring(owner.end),
    );
  }).pipe(Effect.scoped, Effect.provide(RedactionService.layer));

export const withRunOutputOwner = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  route: RunOutputRoute,
  native?: NativeRunOutput,
) =>
  ownRunOutput(
    ({ nativeSink }) =>
      nativeSink === undefined ? effect : effect.pipe(Effect.provideService(StreamFrameSink, nativeSink)),
    route,
    native,
  );

export const withRunOutput = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  { redactionTokens = [] }: { readonly redactionTokens?: readonly string[] } = {},
) {
  const owner = yield* RunOutput;
  const run = (owner: Owner) =>
    (redactionTokens.length === 0 ? Effect.void : owner.redaction.registerValues(redactionTokens)).pipe(
      Effect.andThen(effect.pipe(Effect.provideService(Renderer, owner.renderer))),
    );
  return yield* owner === undefined ? ownRunOutput(run, { kind: "human" }) : Effect.scoped(run(owner));
});
