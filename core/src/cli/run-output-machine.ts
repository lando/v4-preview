import { createLiveChannel } from "@lando/redaction/live-channel";
import { formatPlainDocument } from "@lando/renderer/ui";
import { type Redactor, type TieredRedactionValues, createPayloadRedactor } from "@lando/sdk/secrets";
import type { Renderer, StreamFrameSinkShape } from "@lando/sdk/services";
import type { UiDocument } from "@lando/sdk/ui";
import { Effect } from "effect";
import type { ChildOutputPolicy } from "./child-output";

type Channel = "stdout" | "stderr";
type Render = Renderer["Service"];

export interface RunOutputDestination {
  readonly payload: (
    source: { readonly channel: Channel; readonly kind: "text" | "bytes" },
    bytes: Uint8Array,
  ) => Effect.Effect<void>;
  readonly barrier: (channel: Channel) => Effect.Effect<void>;
  readonly document: Render["output"]["document"];
  readonly end: Effect.Effect<void>;
}

export interface RunOutputMasking {
  readonly redactor: Redactor;
  readonly values: () => TieredRedactionValues;
}

export type RunOutputRoute =
  | { readonly kind: "human" }
  | { readonly kind: "report" }
  | { readonly kind: "frames"; readonly sinks: RunFrameSinks | undefined }
  | { readonly kind: "envelope"; readonly collect: ChildOutputPolicy["collect"] };

interface RunFrameSinks {
  readonly payload: StreamFrameSinkShape;
  readonly document: StreamFrameSinkShape;
}

const discardRunOutput: RunOutputDestination = {
  payload: () => Effect.void,
  barrier: () => Effect.void,
  document: () => Effect.void,
  end: Effect.void,
};

const plainDocument = (redactor: Redactor, doc: UiDocument, plain?: string) =>
  redactor.redactString(plain ?? formatPlainDocument(doc));

const frameRoute = (sinks: RunFrameSinks, masking: RunOutputMasking): RunOutputDestination => {
  const emit = (sink: StreamFrameSinkShape, channel: Channel, chunk: Uint8Array | string) =>
    chunk.length === 0 ? Effect.void : sink.emit({ _tag: channel, kind: "bytes", chunk });
  const stdout = createPayloadRedactor(masking.values);
  const stderr = createPayloadRedactor(masking.values);
  const streams = { stdout, stderr };
  return {
    payload: ({ channel }, bytes) =>
      Effect.suspend(() => emit(sinks.payload, channel, streams[channel].write(bytes))),
    barrier: () => Effect.void,
    document: (doc, options) =>
      emit(
        sinks.document,
        options?.channel ?? "stdout",
        plainDocument(masking.redactor, doc, options?.plain),
      ),
    end: Effect.suspend(() => emit(sinks.payload, "stdout", stdout.flush())).pipe(
      Effect.ensuring(Effect.suspend(() => emit(sinks.payload, "stderr", stderr.flush()))),
    ),
  };
};

const pieceBytes = 16 * 1024;

const collectRoute = (
  collect: ChildOutputPolicy["collect"],
  masking: RunOutputMasking,
): RunOutputDestination => {
  const channel = (fd: Channel) => {
    const live = createLiveChannel({
      kind: "bytes",
      redactor: masking.redactor,
      payloadValues: masking.values,
      maxPieceBytes: pieceBytes,
    });
    const drain = () => {
      for (const { chunk } of live.queue) collect(fd, chunk);
      while (live.queue.length > 0) live.shift();
    };
    return {
      write: (bytes: Uint8Array) => {
        for (let index = 0; index < bytes.length; index += pieceBytes) {
          live.feed(bytes.subarray(index, index + pieceBytes));
          drain();
        }
      },
      end: () => {
        live.end();
        drain();
      },
    };
  };
  const stdout = channel("stdout");
  const stderr = channel("stderr");
  const streams = { stdout, stderr };
  return {
    payload: ({ channel }, bytes) => Effect.sync(() => streams[channel].write(bytes)),
    barrier: () => Effect.void,
    document: (doc, options) =>
      Effect.sync(() => {
        collect(options?.channel ?? "stdout", plainDocument(masking.redactor, doc, options?.plain));
      }),
    end: Effect.sync(() => {
      stdout.end();
      stderr.end();
    }),
  };
};

export const machineRunOutput = (
  route: Exclude<RunOutputRoute, { readonly kind: "human" }>,
  masking: RunOutputMasking,
): RunOutputDestination => {
  switch (route.kind) {
    case "frames":
      return route.sinks === undefined ? discardRunOutput : frameRoute(route.sinks, masking);
    case "envelope":
      return collectRoute(route.collect, masking);
    case "report":
      return discardRunOutput;
    default:
      return route satisfies never;
  }
};
