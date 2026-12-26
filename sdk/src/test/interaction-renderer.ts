import { type Context, Effect } from "effect";
import type { Renderer } from "../services/index.ts";
import { formatPlainUiDocument } from "../ui/index.ts";

export interface InteractionContractRenderer {
  readonly service: Context.Service.Shape<typeof Renderer>;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

export const makeInteractionContractRenderer = (id = "plain"): InteractionContractRenderer => {
  let out = "";
  let err = "";
  return {
    stdout: () => out,
    stderr: () => err,
    service: {
      id,
      capabilities: { color: false, interactive: false, animation: false, notifications: false },
      message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
      output: {
        stdout: (chunk) =>
          Effect.sync(() => {
            out += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          }),
        stderr: (chunk) =>
          Effect.sync(() => {
            err += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          }),
        document: (doc, options) =>
          Effect.sync(() => {
            const text = `${formatPlainUiDocument(doc)}\n`;
            if (options?.channel === "stderr") err += text;
            else out += text;
          }),
      },
    },
  };
};
