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
 * Records the elicitations the server sent, so stdin EOF can resolve the unanswered ones in stream
 * order. At EOF every recorded id gets a synthetic error reply after every frame read before EOF:
 * an answer the client sent first reaches its elicitation, and Effect ignores a reply whose id no
 * request still waits on. Inbound frames are never inspected, so no frame can mark an id answered.
 */
export const makeElicitationLedger = () => {
  // Each id as its JSON text, so the reply carries it unchanged.
  const sent = new Set<string>();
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
          sent.add(JSON.stringify(message.value.id));
      }
    },
    /** Error replies for every elicitation sent; the ledger is empty afterwards. */
    close: (): ReadonlyArray<Uint8Array> => {
      const replies = [...sent].map((id) =>
        encoder.encode(
          `{"jsonrpc":"2.0","id":${id},"error":{"code":-32000,"message":"The client closed stdin before answering."}}\n`,
        ),
      );
      sent.clear();
      return replies;
    },
  };
};
