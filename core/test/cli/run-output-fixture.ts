import { expect } from "bun:test";
import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import { RendererHost, createBufferedRendererIO } from "@lando/renderer/io";
import type { EventError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { Renderer } from "@lando/sdk/services";
import { Context, Effect, Schema } from "effect";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse";
import { type CliOutputSelection, DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog";
import { pluginFlagDefinitions, tryPluginOwnedCommand } from "../../src/cli/run-plugin-owned-command";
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

export const runOutputResult = { done: true, reads: 2 };
const runOutputResultSchema = Schema.Struct({ done: Schema.Boolean, reads: Schema.Number });

export const runOutputSpec = <E, R>(write: Effect.Effect<void, E, R>) =>
  ({
    id: "fixture:run-output",
    namespace: "fixture",
    bootstrap: "minimal",
    resultSchema: runOutputResultSchema,
    run: () => write.pipe(Effect.as(runOutputResult)),
  }) satisfies ExecutableCommandSpec<typeof runOutputResult, E, R>;

export const dispatchRunOutput = async (
  spec: ExecutableCommandSpec,
  options: Partial<CliOutputSelection> = {},
  argv: readonly string[] = [],
) => {
  const io = createBufferedRendererIO();
  const exits: number[] = [];
  const graph: PluginContributionGraphShape = {
    commands: [
      {
        id: spec.id,
        descriptor: { id: spec.id, summary: "" },
        load: async () => spec,
        pluginName: "@example/fixture",
        source: "explicit",
      },
    ],
    plugins: [],
    globalPlugins: [],
    certificateAuthorities: [],
    hostContext: Context.empty(),
  };
  const catalog = createPluginCommandCatalog({
    acquireGraph: () => Effect.succeed(graph),
    context: { io, cwd: process.cwd(), env: { ...process.env }, setExitCode: (code) => exits.push(code) },
  });
  const row = await catalog.resolve(spec.id);
  if (row === undefined || "unavailable" in row || row.spec === undefined)
    throw new TypeError(`Command fixture ${spec.id} did not load.`);
  const tokens = splitCommandTokens(argv, specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;
  expect(
    await tryPluginOwnedCommand(spec.id, row, tokens, undefined, catalog, {
      ...DEFAULT_CLI_OUTPUT_SELECTION,
      rendererMode: "plain",
      ...options,
    }),
  ).toBe(true);
  expect(exits).toEqual([0]);
  return io;
};
