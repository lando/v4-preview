import { RendererHost, createBufferedRendererIO } from "@lando/renderer/io";
import type { EventError } from "@lando/sdk/errors";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { Renderer } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../../src/runtime/invocation-context";

export const recordingRenderer = ({
  stdoutIsTTY = true,
  isTTY = true,
  waitForWrite = () => Effect.void,
  onMessage = () => Effect.void,
}: {
  readonly stdoutIsTTY?: boolean;
  readonly isTTY?: boolean;
  readonly waitForWrite?: (chunk: string | Uint8Array) => Effect.Effect<void>;
  readonly onMessage?: (body: string) => Effect.Effect<void, EventError>;
} = {}) => {
  const transcript: {
    readonly channel: "stdout" | "stderr" | "message" | "stdout-document" | "stderr-document";
    readonly chunk: string | Uint8Array;
  }[] = [];
  const record = (channel: (typeof transcript)[number]["channel"], chunk: string | Uint8Array) =>
    Effect.sync(() => {
      transcript.push({ channel, chunk });
    });
  const write = (channel: "stdout" | "stderr") => (chunk: string | Uint8Array) =>
    waitForWrite(chunk).pipe(Effect.andThen(record(channel, chunk)));
  const message = (body: string) => onMessage(body).pipe(Effect.andThen(record("message", body)));
  const renderer = Renderer.of({
    id: "recording",
    capabilities: RENDERER_CAPABILITIES_NONE,
    message: {
      info: message,
      warn: message,
      error: (body, remediation) => message(remediation === undefined ? body : `${body}\n${remediation}`),
    },
    output: {
      stdout: write("stdout"),
      stderr: write("stderr"),
      document: (doc, options) =>
        record(`${options?.channel ?? "stdout"}-document`, options?.plain ?? doc.title ?? ""),
    },
  });
  const io = createBufferedRendererIO({ stdoutIsTTY, isTTY });
  return {
    renderer,
    transcript,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(Renderer, renderer),
        Effect.provideService(RendererHost, { io, env: {} }),
        Effect.provideService(CliInvocation, {
          io,
          env: {},
          cwd: process.cwd(),
          setExitCode: () => undefined,
        }),
      ),
  };
};
