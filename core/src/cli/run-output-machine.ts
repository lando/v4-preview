import { createLiveChannel } from "@lando/redaction/live-channel";
import { formatPlainDocument } from "@lando/renderer/ui";
import type { Redactor, TieredRedactionValues } from "@lando/sdk/secrets";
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
    /** When these bytes first arrived, if an earlier masking layer held them. */
    heldSince?: number,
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
  | { readonly kind: "frames"; readonly sinks: RunFrameSinks }
  | {
      readonly kind: "envelope";
      readonly collect: ChildOutputPolicy["collect"];
      readonly markTruncated: ChildOutputPolicy["markTruncated"];
    };

interface RunFrameSinks {
  readonly payload: StreamFrameSinkShape & { readonly barrier: (channel: Channel) => Effect.Effect<void> };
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
  return {
    payload: ({ channel }, bytes) => emit(sinks.payload, channel, bytes),
    barrier: sinks.payload.barrier,
    document: (doc, options) =>
      emit(
        sinks.document,
        options?.channel ?? "stdout",
        plainDocument(masking.redactor, doc, options?.plain),
      ),
    end: Effect.void,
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
      barrier: () => {
        live.barrier();
        drain();
      },
    };
  };
  const stdout = channel("stdout");
  const stderr = channel("stderr");
  const streams = { stdout, stderr };
  return {
    payload: ({ channel }, bytes) => Effect.sync(() => streams[channel].write(bytes)),
    barrier: (channel) => Effect.sync(() => streams[channel].barrier()),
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
      return frameRoute(route.sinks, masking);
    case "envelope":
      return collectRoute(route.collect, masking);
    case "report":
      return discardRunOutput;
    default:
      return route satisfies never;
  }
};
