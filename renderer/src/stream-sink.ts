/**
 * Time-bounded streaming sink for command output.
 *
 * Followed logs and machine stream frames arrive one record at a time, but a
 * credential, registered value, or open quoted construct can span several
 * records. Each provenance channel therefore keeps its framing and redaction
 * state across records ({@link createLiveChannel}) and holds an unresolved
 * construct only until the caller-owned clock reaches its deadline. At the
 * deadline the hold fails closed, so a quiet producer can never stall live
 * output indefinitely. The exception is a raw text byte channel (interactive
 * exec and tooling), whose held possible-value prefix expires under the
 * bounded raw-prefix rule so a prompt waiting for input reads in full.
 *
 * Every state change and delivery runs under one semaphore, and one timer per
 * sink sleeps until the earliest held or redelivery deadline. A refused
 * write commits nothing: queued chunks stay at the queue head and raw
 * returned bytes stay retained in their channel, so the retry tick
 * presents each exactly once. `finish` flushes all channels, drains
 * pending output, then interrupts the timer and closes its scope even
 * when a write fails.
 */

import { LIVE_LINE_HOLD_MILLIS } from "@lando/redaction/line-stream";
import { type LiveChannel, createLiveChannel } from "@lando/redaction/live-channel";
import { makeLiveHoldClock, makeLiveHoldTimer } from "@lando/redaction/live-hold-timer";
import { RedactionService } from "@lando/redaction/service";
import {
  encodeStreamStderrFrame,
  encodeStreamStdoutFrame,
  identityRedactor,
} from "@lando/sdk/command-result";
import type { CommandResultFormat } from "@lando/sdk/schema";
import { Renderer, StreamFrameSink, type StreamFrameSinkFrame } from "@lando/sdk/services";
import { DateTime, Effect, Exit, type Fiber, Layer, Option, Scope, Semaphore } from "effect";
import { RendererHost } from "./host.ts";

interface FramedMetadata {
  readonly _tag: "stdout" | "stderr";
  readonly service?: string | undefined;
  readonly source?: string | undefined;
}

/**
 * One line of service output as text shows it, for live and collected output
 * alike: `<service> <stream> [<source>]: <timestamp> <line>`. The timestamp is
 * epoch milliseconds; one that is no valid instant is left out.
 */
export const labeledOutputLine = (label: FramedMetadata, line: string, timestamp?: number): string => {
  const instant = timestamp === undefined ? Option.none() : DateTime.make(timestamp);
  const text = Option.isNone(instant) ? line : `${DateTime.formatIso(instant.value)} ${line}`;
  if (label.service === undefined) return text;
  return label.source === undefined
    ? `${label.service} ${label._tag}: ${text}`
    : `${label.service} ${label._tag} [${label.source}]: ${text}`;
};

interface Channel {
  readonly provenance: Provenance;
  readonly frame: FramedMetadata;
  readonly live: LiveChannel;
}

type Provenance = "native" | "run" | "document";

// Keep the redaction state separate without adding provenance to the wire frames.
const channelKey = (provenance: Provenance, { _tag, service, source }: FramedMetadata) =>
  JSON.stringify([provenance, _tag, service, source]);

const earliest = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined ? right : right === undefined ? left : Math.min(left, right);

/**
 * Build the live stream sink for one command result format. The caller owns
 * `finish`; every path that produces output must run it so held construction
 * is released and the timer scope is closed.
 */
export const makeStreamFrameSink = Effect.fnUntraced(function* (
  format: CommandResultFormat,
  deliver: (body: Effect.Effect<void>) => Effect.Effect<void> = (body) => body,
) {
  const renderer = yield* Renderer;
  const redaction = yield* RedactionService;
  const hostEnv = (yield* RendererHost)?.env ?? process.env;
  const redactor = yield* redaction.forProfile("secrets", { hostEnv });
  const bodyRedactor = yield* redaction.forProfile("secrets", {
    hostEnv,
    excludeWholeTokenValues: true,
  });
  const values = yield* redaction.payloadValues({ hostEnv });
  const encoder = new TextEncoder();
  const channels = new Map<string, Channel>();
  const lock = Semaphore.makeUnsafe(1);
  const timerScope = yield* Scope.make("sequential");
  const { refreshNow, now, timeBound: boundFor } = makeLiveHoldClock();
  const timeBound = boundFor(LIVE_LINE_HOLD_MILLIS);
  let finished = false;

  const metadataFor = (frame: StreamFrameSinkFrame): FramedMetadata => ({
    _tag: frame._tag,
    ...(frame.service === undefined ? {} : { service: redactor.redactString(frame.service) }),
    ...(frame.source === undefined ? {} : { source: redactor.redactString(frame.source) }),
  });

  const newChannel = (provenance: Provenance, frame: StreamFrameSinkFrame): Channel => {
    const common = { payloadValues: values, timeBound };
    let live: LiveChannel;
    if (frame.kind === "record") {
      live = createLiveChannel({
        kind: "record",
        redactor,
        ...common,
        // Text output prefixes each delivered chunk, so a record stays one line.
        ...(format === "text" ? { maxPieceBytes: Number.MAX_SAFE_INTEGER, trackTimestamps: true } : {}),
      });
    } else if (format === "json") {
      live = createLiveChannel({ kind: "bytes", redactor: bodyRedactor, ...common });
    } else {
      // Interactive text output is a raw value-only channel with a bounded hold.
      live = createLiveChannel({ kind: "bytes", redactor: bodyRedactor, raw: true, ...common });
    }
    return { provenance, frame: metadataFor(frame), live };
  };

  const encodeFrame = (channel: Channel, chunk: string) => {
    const options = {
      chunk,
      ...(channel.frame.service === undefined ? {} : { service: channel.frame.service }),
      ...(channel.frame.source === undefined ? {} : { source: channel.frame.source }),
      redactor: identityRedactor,
    };
    return channel.frame._tag === "stdout"
      ? encodeStreamStdoutFrame(options)
      : encodeStreamStderrFrame(options);
  };

  const writeRaw = (channel: Channel, bytes: Uint8Array) =>
    bytes.length === 0
      ? Effect.void
      : channel.frame._tag === "stderr"
        ? renderer.output.stderr(bytes)
        : renderer.output.stdout(bytes);

  // Write bytes a channel returned and commit them only after the write
  // succeeds. A refused write leaves them retained in the channel, whose
  // deadline then drives the retry tick that re-presents them.
  const writeReturned = (channel: Channel, bytes: Uint8Array) =>
    writeRaw(channel, bytes).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (channel.live.kind === "bytes") channel.live.commitReturned();
        }),
      ),
    );

  // When queued chunks a write refused may be drained again. A channel
  // whose hold already committed reports no deadline of its own, so
  // without this the timer would never retry the queue head.
  let queueRetryAt: number | undefined;
  const drain = (channel: Channel): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (channel.live.queue.length > 0) {
        const delivered = channel.live.queue[0];
        if (delivered === undefined) return;
        if (format === "json") {
          yield* renderer.output.stdout(`${yield* encodeFrame(channel, delivered.chunk)}\n`);
        } else {
          // Record chunks carry their own terminator; the labeled line gets it back.
          const line = delivered.chunk.endsWith("\n") ? delivered.chunk.slice(0, -1) : delivered.chunk;
          const output = channel.frame._tag === "stderr" ? renderer.output.stderr : renderer.output.stdout;
          yield* output(`${labeledOutputLine(channel.frame, line, delivered.timestamp)}\n`);
        }
        channel.live.shift();
      }
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && channel.live.queue.length > 0) {
            queueRetryAt = now() + LIVE_LINE_HOLD_MILLIS;
          }
        }),
      ),
    );

  /** End one channel (kind change or finish): release holds, write, drain. */
  const endChannel = Effect.fnUntraced(function* (channel: Channel) {
    yield* writeReturned(channel, channel.live.end());
    yield* drain(channel);
  });

  const earliestDeadline = (): number | undefined => {
    let deadline: number | undefined;
    let queuePending = false;
    for (const channel of channels.values()) {
      deadline = earliest(deadline, channel.live.deadline());
      if (channel.live.queue.length > 0) queuePending = true;
    }
    if (queuePending) deadline = earliest(deadline, queueRetryAt ?? now());
    return deadline;
  };

  const expireDue = Effect.gen(function* () {
    for (const channel of channels.values()) {
      const deadline = channel.live.deadline();
      if (deadline !== undefined && now() >= deadline) {
        // A raw channel returns its expired bytes; a held channel queues.
        if (channel.live.kind === "bytes") yield* writeReturned(channel, channel.live.expire());
        else channel.live.expire();
      }
      yield* drain(channel);
    }
  });

  const delay = makeLiveHoldTimer({
    // Wait for the terminal before locking channel state: prompt barriers use the same channel lock.
    lock: { withPermits: (permits) => (body) => deliver(lock.withPermits(permits)(body)) },
    scope: timerScope,
    refreshNow,
    now,
    deadline: earliestDeadline,
    expire: expireDue,
    isFinished: () => finished,
  });
  const parentScope = yield* Effect.serviceOption(Scope.Scope);
  if (Option.isSome(parentScope)) {
    yield* Effect.addFinalizer(() => delay.close()).pipe(
      Effect.provideService(Scope.Scope, parentScope.value),
    );
  }

  /** Runs one locked state change, then interrupts a superseded timer outside the lock. */
  const serialized = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const state: { stale: Fiber.Fiber<void> | undefined } = { stale: undefined };
    const effect = lock.withPermits(1)(
      body.pipe(
        // A throwing delivery still arms the timer for the hold it left.
        Effect.ensuring(
          Effect.suspend(() =>
            delay.schedule().pipe(
              Effect.tap((stale) =>
                Effect.sync(() => {
                  state.stale = stale;
                }),
              ),
            ),
          ),
        ),
      ),
    );
    return effect.pipe(Effect.ensuring(Effect.suspend(() => delay.interrupt(state.stale))));
  };

  const handleFrame = Effect.fnUntraced(function* (provenance: Provenance, frame: StreamFrameSinkFrame) {
    if (format === "yaml") return;
    const key = channelKey(provenance, frame);
    const existing = channels.get(key);
    if (existing !== undefined && existing.live.kind !== frame.kind) {
      yield* endChannel(existing);
      channels.delete(key);
    }
    let channel = channels.get(key);
    if (channel === undefined) {
      channel = newChannel(provenance, frame);
      channels.set(key, channel);
    }
    if (frame.kind === "record") {
      if (channel.live.kind !== "record") return;
      channel.live.feed(frame.chunk, frame.timestamp);
      yield* drain(channel);
      return;
    }
    if (channel.live.kind !== "bytes") return;
    const bytes = typeof frame.chunk === "string" ? encoder.encode(frame.chunk) : frame.chunk;
    yield* writeReturned(channel, channel.live.feed(bytes));
    yield* drain(channel);
  });

  const emit = Effect.fnUntraced(function* (
    provenance: Provenance,
    frame: StreamFrameSinkFrame,
  ): Effect.fn.Return<void> {
    yield* serialized(
      Effect.gen(function* () {
        yield* refreshNow;
        if (finished) return yield* Effect.die(new Error("Command output is already finished."));
        yield* handleFrame(provenance, frame);
      }),
    );
  });

  const finish = Effect.fnUntraced(function* (): Effect.fn.Return<void> {
    let stale: Fiber.Fiber<void> | undefined;
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          finished = true;
          stale = yield* delay.schedule();
          yield* refreshNow;
          for (const [key, channel] of channels) {
            yield* endChannel(channel);
            if (channel.live.queue.length === 0) channels.delete(key);
          }
        }),
      )
      .pipe(
        Effect.ensuring(Effect.suspend(() => delay.interrupt(stale))),
        Effect.ensuring(Effect.suspend(() => delay.close())),
      );
  });

  const sinkFor = (provenance: Provenance) =>
    StreamFrameSink.of({ emit: (frame) => emit(provenance, frame) });
  return {
    sink: sinkFor("native"),
    discardNativeTail: serialized(
      Effect.sync(() => {
        // The missing suffix may have completed a held value. Do not flush it at finish.
        for (const [key, channel] of channels) if (channel.provenance === "native") channels.delete(key);
      }),
    ),
    runOutput: {
      payload: {
        ...sinkFor("run"),
        barrier: (_tag: FramedMetadata["_tag"]) =>
          serialized(
            Effect.gen(function* () {
              const channel = channels.get(channelKey("run", { _tag }));
              if (channel?.live.kind !== "bytes") return;
              yield* refreshNow;
              yield* writeReturned(channel, channel.live.barrier());
              yield* drain(channel);
            }),
          ),
        // Re-present whatever a refused write left retained or queued,
        // without feeding the same bytes through the channel again.
        retry: (_tag: FramedMetadata["_tag"]) =>
          serialized(
            Effect.gen(function* () {
              const channel = channels.get(channelKey("run", { _tag }));
              if (channel === undefined) return;
              yield* refreshNow;
              if (channel.live.kind === "bytes") {
                yield* writeReturned(channel, channel.live.expire());
              }
              yield* drain(channel);
            }),
          ),
      },
      document: sinkFor("document"),
    },
    finish: () => deliver(finish()),
  };
});

export const layerStreamFrameSink = (format: CommandResultFormat) =>
  Layer.effect(
    StreamFrameSink,
    Effect.gen(function* () {
      const owner = yield* makeStreamFrameSink(format);
      yield* Effect.addFinalizer(owner.finish);
      return owner.sink;
    }),
  );
