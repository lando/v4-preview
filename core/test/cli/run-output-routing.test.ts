import { expect, test } from "bun:test";
import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { CommandOutput, CommandResultEnvelope, StreamFrame } from "@lando/sdk/schema";
import { Renderer, StreamFrameSink } from "@lando/sdk/services";
import { uiDocument } from "@lando/sdk/ui";
import { Context, Effect, Schema } from "effect";
import { ChildOutput } from "../../src/cli/child-output";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse";
import { type CliOutputSelection, DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog";
import { pluginFlagDefinitions, tryPluginOwnedCommand } from "../../src/cli/run-plugin-owned-command";

const assignmentLine = "progress password=hunter2xyz\n";
const safeLine = "progress [redacted] done\n";
const resultSchema = Schema.Struct({ done: Schema.Boolean, reads: Schema.Number });
const result = { done: true, reads: 2 };
const encode = (text: string) => new TextEncoder().encode(text);

const specFor = <E, R>(write: Effect.Effect<void, E, R>) =>
  ({
    id: "fixture:run-output",
    namespace: "fixture",
    bootstrap: "minimal",
    resultSchema,
    run: () => write.pipe(Effect.as(result)),
  }) satisfies ExecutableCommandSpec<typeof result, E, R>;

const dispatch = async (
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

const splitLine = Effect.gen(function* () {
  yield* (yield* RedactionService).registerValues(["hunter2xyz"]);
  const { output } = yield* Renderer;
  yield* output.stdout("progress hunt");
  yield* output.stdout(encode("er2xyz done\n"));
});

const envelopeOutput = { chunks: [{ _tag: "stdout", chunk: safeLine }], truncated: false } as const;
const parseEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope));
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame));
const parseFrame = (line: string) => decodeFrame(line);

test.each([
  ["plain", "json"],
  ["lando", "json"],
  ["plain", "yaml"],
  ["lando", "yaml"],
] as const)(
  "%s %s emits one envelope for the password-assignment repro",
  async (rendererMode, resultFormat) => {
    const write = Effect.flatMap(Renderer, ({ output }) => output.stdout(assignmentLine));
    const io = await dispatch(specFor(write), { rendererMode, resultFormat });

    const envelope =
      resultFormat === "json"
        ? parseEnvelope(io.stdout())
        : Schema.decodeUnknownSync(CommandResultEnvelope)(Bun.YAML.parse(io.stdout()));
    expect(envelope).toMatchObject({ ok: true, result });
    expect(envelope.output?.chunks.map(({ chunk }) => chunk).join("")).toContain(
      "progress password=[redacted]",
    );
    expect(io.stdout()).not.toContain("hunter2xyz");
    expect(io.stderr()).not.toContain("progress password=");
  },
);

test.each(["plain", "lando"] as const)(
  "%s text keeps unregistered run payload unchanged",
  async (rendererMode) => {
    const spec = specFor(Effect.flatMap(Renderer, ({ output }) => output.stdout(assignmentLine)));
    const io = await dispatch(spec, { rendererMode, resultFormat: "text" });

    expect(io.stdout()).toBe(assignmentLine);
  },
);

test.each([
  ["plain", "ndjson"],
  ["lando", "json"],
] as const)(
  "%s live %s masks a value across a native record and emits it before the result",
  async (rendererMode, resultFormat) => {
    const write = Effect.gen(function* () {
      yield* (yield* RedactionService).registerValues(["hunter2xyz"]);
      const { output } = yield* Renderer;
      const sink = yield* StreamFrameSink;
      yield* output.stdout("progress hunt");
      yield* sink.emit({ _tag: "stdout", kind: "record", chunk: "native record" });
      yield* output.stdout(encode("er2xyz done\n"));
    });
    const io = await dispatch({ ...specFor(write), streamingMode: "live" }, { rendererMode, resultFormat });

    const frames = io.stdoutLines().map(parseFrame);
    expect(frames.filter((frame) => frame._tag === "stdout")).toEqual([
      { _tag: "stdout", chunk: "native record\n" },
      { _tag: "stdout", chunk: safeLine },
    ]);
    expect(frames.at(-1)).toMatchObject({ _tag: "result", envelope: { ok: true, result } });
  },
);

test("a native record does not split the run's pattern redaction stream", async () => {
  const write = Effect.gen(function* () {
    const { output } = yield* Renderer;
    const sink = yield* StreamFrameSink;
    yield* output.stdout('password="private');
    yield* sink.emit({ _tag: "stdout", kind: "record", chunk: "native record" });
    yield* output.stdout(' continuation"\n');
  });
  const io = await dispatch({ ...specFor(write), streamingMode: "live" }, { resultFormat: "ndjson" });

  const [native, ...run] = io
    .stdoutLines()
    .map(parseFrame)
    .filter((frame) => frame._tag === "stdout");
  expect(native).toEqual({ _tag: "stdout", chunk: "native record\n" });
  const text = run.map(({ chunk }) => chunk).join("");
  expect(text).toContain("password=[redacted]");
  expect(text).not.toMatch(/private|continuation/u);
});

test("jq can select collected output while native live data is discarded", async () => {
  const write = splitLine.pipe(
    Effect.andThen(
      Effect.flatMap(StreamFrameSink, (sink) =>
        sink.emit({ _tag: "stdout", kind: "bytes", chunk: "native only\n" }),
      ),
    ),
  );
  const spec = { ...specFor(write), streamingMode: "live" } as const;
  const io = await dispatch(spec, { resultFormat: "json", jqExpression: ".output" });

  expect(Schema.decodeUnknownSync(Schema.fromJsonString(CommandOutput))(io.stdout())).toEqual(envelopeOutput);
});

test("granted stdout keeps exact payload bytes while stderr carries only the envelope", async () => {
  const bytes = new Uint8Array([0xff, 0, 10]);
  const spec: ExecutableCommandSpec = {
    ...specFor(splitLine),
    args: { destination: { type: "string", stdio: "stdout" } },
    run: (input) =>
      Effect.gen(function* () {
        const write = input.stdio?.stdout;
        if (write === undefined) return yield* Effect.die("Missing stdout grant");
        yield* write(bytes);
        yield* splitLine;
        return result;
      }),
  };
  const io = await dispatch(spec, { resultFormat: "json" }, ["-"]);

  expect(io.stdoutBytes()).toEqual(bytes);
  expect(parseEnvelope(io.stderr())).toMatchObject({ ok: true, result, output: envelopeOutput });
});

test("run collection retains a bounded tail without spending the child output budget", async () => {
  const write = Effect.gen(function* () {
    const { output } = yield* Renderer;
    const child = yield* ChildOutput;
    if (child === undefined) return yield* Effect.die("Missing child output policy");
    yield* output.stdout("x".repeat(1024 * 1024 + 1));
    yield* output.stdout("\nlast run line\n");
    // Exercise the actual boundary policy without launching a subprocess just to produce padding.
    yield* child.append(
      "fixture",
      { stdout: "x".repeat(1024 * 1024), stderr: "" },
      { stdout: "child\n", stderr: "" },
    );
  });
  const io = await dispatch(specFor(write), { resultFormat: "json" });

  const envelope = parseEnvelope(io.stdout());
  const chunks = envelope.output?.chunks ?? [];
  expect(envelope.ok).toBe(true);
  expect(envelope.output?.truncated).toBe(true);
  expect(chunks.slice(-2)).toEqual([
    { _tag: "stdout", chunk: "last run line\n" },
    { _tag: "stdout", chunk: "child\n" },
  ]);
  expect(
    chunks
      .filter(({ chunk }) => chunk !== "child\n")
      .reduce((size, { chunk }) => size + Buffer.byteLength(chunk), 0),
  ).toBeLessThanOrEqual(1024 * 1024);
});

test("an oversized collected chunk is dropped without evicting earlier run output", async () => {
  const write = Effect.gen(function* () {
    const { output } = yield* Renderer;
    yield* output.stdout("first run line\n");
    yield* output.document(uiDocument({ title: "large" }), { plain: "x".repeat(1024 * 1024 + 1) });
  });
  const io = await dispatch(specFor(write), { resultFormat: "json" });

  expect(parseEnvelope(io.stdout()).output).toEqual({
    chunks: [{ _tag: "stdout", chunk: "first run line\n" }],
    truncated: true,
  });
});

test("an over-budget document can leave only the truncation flag after projection", async () => {
  const write = Effect.flatMap(Renderer, ({ output }) =>
    output.document(uiDocument({ title: "large" }), { plain: "x".repeat(1024 * 1024 + 1) }),
  );
  const io = await dispatch(specFor(write), { resultFormat: "json", projectResultKeys: ["done"] });

  expect(parseEnvelope(io.stdout())).toMatchObject({
    ok: true,
    result: { done: true },
    output: { chunks: [], truncated: true },
  });
  expect(parseEnvelope(io.stdout()).result).toEqual({ done: true });
});

test.each(["json", "ndjson"] as const)(
  "machine %s writes documents as plain output without breaking the run stream",
  async (resultFormat) => {
    const write = Effect.gen(function* () {
      yield* (yield* RedactionService).registerValues(["hunter2xyz"]);
      const { output } = yield* Renderer;
      yield* output.stdout("progress hunt");
      yield* output.document(uiDocument({ title: "Document title" }), { plain: "one document\n" });
      yield* output.stdout("er2xyz done\n");
    });
    const spec = {
      ...specFor(write),
      ...(resultFormat === "ndjson" ? { streamingMode: "live" as const } : {}),
    };
    const io = await dispatch(spec, { resultFormat });

    const chunks =
      resultFormat === "ndjson"
        ? io
            .stdoutLines()
            .map(parseFrame)
            .filter((frame) => frame._tag === "stdout" || frame._tag === "stderr")
        : parseEnvelope(io.stdout()).output?.chunks;
    expect(chunks).toEqual([
      { _tag: "stdout", chunk: "one document\n" },
      { _tag: "stdout", chunk: safeLine },
    ]);
  },
);
