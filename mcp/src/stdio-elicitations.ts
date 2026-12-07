import { Option, Schema } from "effect";

const ELICITATION_METHOD = "elicitation/create";

const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    method: Schema.optional(Schema.String),
  }),
);
const decodeMessage = Schema.decodeUnknownOption(Message);

/**
 * Tracks the elicitations the server sent that the client has not answered, so stdin EOF can
 * resolve them in stream order. A synthetic error reply goes after every frame read before EOF:
 * an answer the client sent first always reaches its elicitation, and one never sent fails it.
 */
export const makeElicitationLedger = () => {
  // Each id as its JSON text, so the reply carries it unchanged.
  const unanswered = new Set<string>();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return {
    sent: (chunk: string | Uint8Array): void => {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
      if (!text.includes(`"${ELICITATION_METHOD}"`)) return;
      for (const line of text.split("\n")) {
        const message = decodeMessage(line);
        if (
          Option.isSome(message) &&
          message.value.method === ELICITATION_METHOD &&
          message.value.id !== undefined
        )
          unanswered.add(JSON.stringify(message.value.id));
      }
    },
    read: (frame: Uint8Array): void => {
      if (unanswered.size === 0) return;
      const message = decodeMessage(decoder.decode(frame));
      if (Option.isSome(message) && message.value.method === undefined && message.value.id !== undefined)
        unanswered.delete(JSON.stringify(message.value.id));
    },
    /** Error replies for every unanswered elicitation; the ledger is empty afterwards. */
    close: (): ReadonlyArray<Uint8Array> => {
      const replies = [...unanswered].map((id) =>
        encoder.encode(
          `{"jsonrpc":"2.0","id":${id},"error":{"code":-32000,"message":"The client closed stdin before answering."}}\n`,
        ),
      );
      unanswered.clear();
      return replies;
    },
  };
};
