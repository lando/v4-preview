import { createAttributedPayload } from "@lando/redaction/attributed-payload";
import { RedactionService } from "@lando/redaction/service";
import { RendererHost } from "@lando/renderer/io";
import { Renderer } from "@lando/sdk/services";
import { redactUiDocument } from "@lando/sdk/ui";
import { type Cause, Context, Deferred, Effect, Fiber, Queue } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import {
  type RunOutputDestination,
  type RunOutputMasking,
  type RunOutputRoute,
  machineRunOutput,
} from "./run-output-machine";

type Channel = "stdout" | "stderr";
type Render = Renderer["Service"];
type Source = { readonly channel: Channel; readonly kind: "text" | "bytes" };
type Run = { readonly source: Source; readonly parts: Uint8Array[] };

const sources = {
  stdout: { text: { channel: "stdout", kind: "text" }, bytes: { channel: "stdout", kind: "bytes" } },
  stderr: { text: { channel: "stderr", kind: "text" }, bytes: { channel: "stderr", kind: "bytes" } },
} as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const joinedBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const [first] = parts;
  if (parts.length === 1 && first !== undefined) return first;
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
  readonly redaction: RedactionService["Service"];
  readonly end: Effect.Effect<void>;
}

const RunOutput = Context.Reference<Owner | undefined>("@lando/core/RunOutput", {
  defaultValue: () => undefined,
});

const makeOwner = Effect.fnUntraced(function* (route: RunOutputRoute) {
  const renderer = yield* Renderer;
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
  // The consumer handles heterogeneous delivery results through each entry's own typed receipt.
  const queue = yield* Queue.unbounded<Effect.Effect<void>, Cause.Done>();
  const pending = new Set<Effect.Effect<boolean>>();
  const worker = yield* Effect.forkScoped(
    Queue.take(queue).pipe(
      Effect.flatten,
      Effect.forever,
      Effect.catchTag("Done", () => destination.end),
      Effect.ensuring(
        Queue.shutdown(queue).pipe(
          Effect.andThen(Effect.forEach(pending, (cancel) => cancel, { discard: true })),
          Effect.andThen(Effect.sync(() => pending.clear())),
        ),
      ),
    ),
  );
  const submit = Effect.fnUntraced(function* <E>(write: Effect.Effect<void, E>): Effect.fn.Return<void, E> {
    const receipt = yield* Deferred.make<void, E>();
    const cancel = Deferred.interrupt(receipt);
    const entry = Effect.exit(write).pipe(
      Effect.flatMap((exit) => Deferred.done(receipt, exit)),
      Effect.andThen(Effect.sync(() => void pending.delete(cancel))),
    );
    // Admission and tracking are one synchronous step, separate from delivery.
    const admitted = yield* Effect.sync(() => {
      pending.add(cancel);
      if (Queue.offerUnsafe(queue, entry)) return true;
      pending.delete(cancel);
      return false;
    });
    return admitted ? yield* Deferred.await(receipt) : yield* Effect.interrupt;
  });
  const payload = (channel: Channel) => (chunk: string | Uint8Array) =>
    Effect.suspend(() =>
      submit(
        typeof chunk === "string"
          ? destination.payload(sources[channel].text, encoder.encode(chunk))
          : destination.payload(sources[channel].bytes, new Uint8Array(chunk)),
      ),
    );
  const around = <E>(channel: Channel, write: () => Effect.Effect<void, E>) =>
    submit(destination.barrier(channel).pipe(Effect.andThen(Effect.suspend(write))));

  return {
    redaction,
    renderer: Renderer.of({
      id: renderer.id,
      get capabilities() {
        return renderer.capabilities;
      },
      message: {
        info: (body) => around("stderr", () => renderer.message.info(redactString(body))),
        warn: (body) => around("stderr", () => renderer.message.warn(redactString(body))),
        error: (body, remediation) =>
          around("stderr", () =>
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
          around(options?.channel ?? "stdout", () => destination.document(doc, options)),
      },
    }),
    end: Queue.end(queue).pipe(Effect.andThen(Fiber.join(worker))),
  } satisfies Owner;
});

/** Join the run and its child fibers, including their finalizers, before ending the owner. */
const ownRunOutput = <A, E, R>(use: (owner: Owner) => Effect.Effect<A, E, R>, route: RunOutputRoute) =>
  Effect.gen(function* () {
    const owner = yield* makeOwner(route);
    const producers = use(owner).pipe(Effect.provideService(RunOutput, owner), Effect.scoped);
    return yield* Effect.forkScoped(producers, { startImmediately: true }).pipe(
      Effect.flatMap(Fiber.join),
      Effect.scoped,
      Effect.ensuring(owner.end),
    );
  }).pipe(Effect.scoped, Effect.provide(RedactionService.layer));

export const withRunOutputOwner = <A, E, R>(effect: Effect.Effect<A, E, R>, route: RunOutputRoute) =>
  ownRunOutput(() => effect, route);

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
