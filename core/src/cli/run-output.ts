import {
  LIVE_PAYLOAD_HOLD_MILLIS,
  type LineStreamTimeBound,
  createAttributedPayload,
} from "@lando/redaction/attributed-payload";
import { makeLiveHoldClock, makeLiveHoldTimer } from "@lando/redaction/live-hold-timer";
import { RedactionService } from "@lando/redaction/service";
import { RendererHost } from "@lando/renderer/io";
import { Renderer, StreamFrameSink, type StreamFrameSinkShape } from "@lando/sdk/services";
import { redactUiDocument } from "@lando/sdk/ui";
import { Context, Effect, Exit, Fiber, Scope, Semaphore } from "effect";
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
type Run = {
  readonly source: Source;
  readonly parts: [Uint8Array, ...Uint8Array[]];
  heldSince: number | undefined;
  /**
   * The downstream destination already consumed these bytes (its matcher
   * advanced) but refused the write, so a retry must drain downstream
   * instead of feeding the same bytes through it a second time.
   */
  handedOff: boolean;
};

/** Clock and hold-change hooks the owner shares with every masking layer. */
interface MaskingHooks {
  /** Absent on machine routes: their holds never expire. */
  readonly timeBound: LineStreamTimeBound | undefined;
  readonly refreshNow: Effect.Effect<void>;
  /** The shared clock snapshot `refreshNow` maintains. */
  readonly now: () => number;
  readonly onHoldChange: () => Effect.Effect<void>;
}

interface MaskingLayer {
  readonly destination: RunOutputDestination;
  readonly deadline: () => number | undefined;
  readonly expireDue: Effect.Effect<void>;
}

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
  hooks: MaskingHooks,
): MaskingLayer => {
  const runs: Run[] = [];
  const onRelease = (source: Source, bytes: Uint8Array, heldSince?: number) => {
    const last = runs.at(-1);
    // Merge only runs that arrived together: merging a fresh tail into an
    // older run would date it from the older bytes, and a downstream hold
    // on the tail could then expire with no quiet period of its own.
    if (last?.source === source && last.heldSince === heldSince && !last.handedOff) last.parts.push(bytes);
    else runs.push({ source, parts: [bytes], heldSince, handedOff: false });
  };
  const payloadOptions = hooks.timeBound === undefined ? {} : { timeBound: hooks.timeBound };
  const stdout = createAttributedPayload(values, onRelease, payloadOptions);
  const stderr = mode === "merged" ? stdout : createAttributedPayload(values, onRelease, payloadOptions);
  const streams = { stdout, stderr };
  // When runs a write refused may be presented again. Their hold already
  // committed, so without this deadline the owner's timer would never
  // retry them during a quiet wait.
  let deliveryRetryAt: number | undefined;
  // A failing delivery leaves its run and the rest queued for the next
  // drain, in order, instead of dropping everything after it. A run the
  // downstream destination consumed before refusing is retried through
  // its `retry` drain, never fed through its matcher a second time.
  const drainRuns: Effect.Effect<void> = Effect.suspend(() => {
    const next = runs[0];
    if (next === undefined) return Effect.void;
    const attempt =
      next.handedOff && destination.retry !== undefined
        ? destination.retry(next.source.channel)
        : destination.payload(next.source, joinedBytes(next.parts), next.heldSince);
    // A destination with `retry` consumes before it can fail, so the
    // hand-off is recorded before the attempt, whatever its outcome.
    if (destination.retry !== undefined) next.handedOff = true;
    return attempt.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          runs.shift();
        }),
      ),
      Effect.andThen(drainRuns),
    );
  });
  const deliver: Effect.Effect<void> = drainRuns.pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit) && runs.length > 0) {
          deliveryRetryAt = hooks.now() + LIVE_PAYLOAD_HOLD_MILLIS;
        } else if (runs.length === 0) {
          deliveryRetryAt = undefined;
        }
      }),
    ),
  );
  const deadline = (): number | undefined => {
    const out = stdout.deadline();
    const err = stderr === stdout ? undefined : stderr.deadline();
    const holdDeadline = out === undefined ? err : err === undefined ? out : Math.min(out, err);
    const retryDeadline = runs.length === 0 ? undefined : (deliveryRetryAt ?? hooks.now());
    if (holdDeadline === undefined) return retryDeadline;
    return retryDeadline === undefined ? holdDeadline : Math.min(holdDeadline, retryDeadline);
  };
  // Only a deadline change can move the owner's timer, so steady streaming
  // without a hold never touches it.
  let notifiedDeadline: number | undefined;
  const notifyHoldChange = Effect.suspend(() => {
    const current = deadline();
    if (current === notifiedDeadline) return Effect.void;
    notifiedDeadline = current;
    return hooks.onHoldChange();
  });
  return {
    destination: {
      ...destination,
      // Notify in an ensuring: a throwing delivery must not leave the
      // hold it opened without a timer.
      payload: (source, bytes, heldSince) =>
        hooks.refreshNow.pipe(
          Effect.andThen(
            Effect.sync(() =>
              streams[source.channel].write(
                source,
                bytes,
                heldSince === undefined ? undefined : { heldSince },
              ),
            ),
          ),
          Effect.andThen(deliver),
          Effect.ensuring(notifyHoldChange),
        ),
      // This layer consumed the bytes into its matcher before any write
      // could fail, so its retry only drains the queued runs.
      retry: () => deliver.pipe(Effect.ensuring(notifyHoldChange)),
      barrier: (channel) =>
        Effect.sync(() => streams[channel].barrier()).pipe(
          Effect.andThen(deliver),
          Effect.andThen(destination.barrier(channel)),
          Effect.ensuring(notifyHoldChange),
        ),
      end: Effect.sync(() => {
        stdout.flush();
        if (stderr !== stdout) stderr.flush();
      }).pipe(Effect.andThen(deliver), Effect.ensuring(destination.end), Effect.ensuring(notifyHoldChange)),
    },
    deadline,
    expireDue: hooks.refreshNow.pipe(
      Effect.andThen(
        Effect.sync(() => {
          stdout.expire();
          if (stderr !== stdout) stderr.expire();
        }),
      ),
      Effect.andThen(deliver),
      Effect.ensuring(notifyHoldChange),
    ),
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
  const options = { hostEnv: (yield* CliInvocation).env };
  const host = yield* RendererHost;
  const values = yield* redaction.payloadValues(options);
  const redactor = yield* redaction.forProfile("secrets", options);
  const { redactString } = redactor;
  const terminal = terminalDestination(renderer.output, redactor);
  const sameTerminal = host?.io.isTTY === true && host.io.stdoutIsTTY === true;
  // One caller clock for every masking layer.
  const { refreshNow, now, timeBound } = makeLiveHoldClock();
  // Replaced once the queue and timer exist; masking layers read it per change.
  let scheduleHoldExpiry: Effect.Effect<void> = Effect.void;
  const hooks: MaskingHooks = {
    // Only the human route expires a hold: raw release exists for a person
    // reading a prompt. Envelope and report captures must stay exact, so
    // their holds resolve only on later bytes, a barrier, or the end; the
    // frames route's inner live channel already expires fail-closed, and
    // an outer expiry would only stack a second hold in front of it.
    timeBound: route.kind === "human" ? timeBound(LIVE_PAYLOAD_HOLD_MILLIS) : undefined,
    refreshNow,
    now,
    onHoldChange: () => scheduleHoldExpiry,
  };
  const inner =
    route.kind === "human" && !sameTerminal
      ? withPayloadMasking(terminal, values, "per-fd", hooks)
      : undefined;
  const downstream =
    route.kind === "human" ? (inner?.destination ?? terminal) : machineRunOutput(route, { values, redactor });
  const outer = withPayloadMasking(downstream, values, "merged", hooks);
  const destination = outer.destination;
  const maskingLayers = inner === undefined ? [outer] : [outer, inner];
  const intervene = destination.barrier("stderr").pipe(Effect.andThen(destination.barrier("stdout")));
  const { submit, end } = yield* makeRunOutputQueue(gate, {
    end: destination.end,
    truncated: (route.kind === "envelope"
      ? intervene.pipe(Effect.andThen(Effect.sync(route.markTruncated)))
      : intervene
    ).pipe(Effect.andThen(native?.discardNativeTail ?? Effect.void)),
  });
  // A held possible-value prefix expires through the same queue as every
  // write, so expiry can never overtake or be overtaken by admitted output,
  // and a prompt lease delays it exactly as it delays a write. Scheduling
  // forks off the queue worker: the timer tick holds the lock while its
  // expiry delivery notifies, so awaiting the lock there would deadlock.
  const lock = Semaphore.makeUnsafe(1);
  const timerScope = yield* Scope.make("sequential");
  let finished = false;
  // Deadlines whose expiry is admitted to the queue but not yet delivered.
  // While a prompt lease is held, admission does not deliver, so without
  // this the timer would reschedule the same past deadline immediately
  // and flood the queue with expiry entries until it truncates output.
  const expiryInFlight = new Set<number>();
  const layerDeadline = (): number | undefined => {
    let earliest: number | undefined;
    for (const layer of maskingLayers) {
      const current = layer.deadline();
      if (current === undefined || expiryInFlight.has(current)) continue;
      if (earliest === undefined || current < earliest) earliest = current;
    }
    return earliest;
  };
  const delay = makeLiveHoldTimer({
    lock,
    scope: timerScope,
    refreshNow,
    now,
    deadline: layerDeadline,
    expire: Effect.suspend(() => {
      const due = layerDeadline();
      if (due === undefined) return Effect.void;
      expiryInFlight.add(due);
      return submit(
        () => 0,
        () =>
          Effect.forEach(maskingLayers, (layer) => layer.expireDue, { discard: true }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                expiryInFlight.delete(due);
              }).pipe(Effect.andThen(Effect.suspend(() => scheduleHoldExpiry))),
            ),
          ),
        { exemptFromLeaseCap: true },
      );
    }),
    isFinished: () => finished,
  });
  yield* Effect.addFinalizer(() => delay.close());
  scheduleHoldExpiry = Effect.forkChild(
    lock
      .withPermits(1)(delay.schedule())
      .pipe(Effect.flatMap((stale) => delay.interrupt(stale))),
  ).pipe(Effect.asVoid);
  const ownerEnd = Effect.suspend(() => {
    finished = true;
    return end.pipe(Effect.ensuring(delay.close()));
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
    end: ownerEnd,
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
