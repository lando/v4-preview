import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { StreamFrame } from "@lando/sdk/schema";
import { Renderer, RuntimeProviderRegistry, StreamFrameSink } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { type ResultFormat, commandResultFormats } from "../../src/cli/format-flags.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import { tryPluginCommandHelp } from "../../src/cli/help-dispatch.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog.ts";
import { runCli } from "../../src/cli/run.ts";
import {
  pluginCommandHelpPage,
  pluginFlagDefinitions,
  tryPluginOwnedCommand,
} from "../../src/cli/run-plugin-owned-command.ts";
import type { CliInvocationContext } from "../../src/runtime/invocation-context.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

const Result = Schema.Struct({ done: Schema.Boolean, sawSink: Schema.Boolean });

/** A plugin command that streams a line through the sink when it has one. */
const liveSpec = (onRun: () => void = () => undefined): ExecutableCommandSpec => ({
  id: "fixture:stream",
  summary: "Stream fixture output.",
  namespace: "fixture",
  bootstrap: "minimal",
  streamingMode: "live",
  resultSchema: Result,
  run: () =>
    Effect.gen(function* () {
      const sink = yield* Effect.serviceOption(StreamFrameSink);
      if (Option.isSome(sink))
        yield* sink.value.emit({ _tag: "stdout", kind: "bytes", chunk: "first line\n" });
      onRun();
      return { done: true, sawSink: Option.isSome(sink) };
    }),
});

const collectedSpec = (onRun: () => void = () => undefined): ExecutableCommandSpec => {
  const { streamingMode: _live, ...spec } = liveSpec(onRun);
  return { ...spec, id: "fixture:collect", summary: "Collect fixture output." };
};

const graphFor = (spec: ExecutableCommandSpec): PluginContributionGraphShape => ({
  commands: [
    {
      id: spec.id,
      descriptor: { id: spec.id, summary: spec.summary ?? "" },
      load: async () => spec,
      pluginName: "@example/fixture",
      source: "explicit",
    },
  ],
  plugins: [],
  globalPlugins: [],
  certificateAuthorities: [],
  hostContext: Context.empty(),
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const invocation = async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-plugin-streaming-"));
  roots.push(cwd);
  return invocationAt(cwd);
};

const invocationAt = (cwd: string) => {
  const io = createBufferedRendererIO();
  const exitCodes: number[] = [];
  const context: CliInvocationContext = {
    cwd,
    env: { ...process.env },
    io,
    setExitCode: (code) => exitCodes.push(code),
  };
  return { io, exitCodes, context };
};

const dispatch = async (spec: ExecutableCommandSpec, format: ResultFormat, context: CliInvocationContext) => {
  const catalog = createPluginCommandCatalog({ acquireGraph: () => Effect.succeed(graphFor(spec)), context });
  const row = await catalog.resolve(spec.id);
  if (row === undefined || "unavailable" in row || row.spec === undefined)
    throw new Error(`No loaded plugin row for ${spec.id}.`);
  const tokens = splitCommandTokens([], specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;
  return tryPluginOwnedCommand(spec.id, row, tokens, undefined, catalog, {
    ...DEFAULT_CLI_OUTPUT_SELECTION,
    resultFormat: format,
    rendererMode: "plain",
  });
};

const framesOf = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame))(line));

describe("plugin command live streaming", () => {
  test("run-output finalizer tail flushes before the live sink finishes and the terminal result renders", async () => {
    const { io, context } = await invocation();
    const canary = "shielded-run-value";
    const sinkCanary = "sink-tail-value";
    const spec = {
      ...liveSpec(),
      run: () =>
        Effect.gen(function* () {
          yield* (yield* RedactionService).registerValues([canary, sinkCanary]);
          const { output } = yield* Renderer;
          const sink = yield* StreamFrameSink;
          yield* sink.emit({ _tag: "stdout", kind: "bytes", chunk: sinkCanary.slice(0, 9) });
          yield* Effect.addFinalizer(() => output.stdout(canary.slice(0, 8)));
          return { done: true, sawSink: true };
        }),
      render: () => Effect.flatMap(Renderer, ({ output }) => output.stdout("terminal-result\n")),
    } satisfies ExecutableCommandSpec;

    await dispatch(spec, "text", context);

    expect(io.stdout()).toBe("shieldedsink-tailterminal-result\n");
  });

  test("help advertises ndjson only for a command that streams live", () => {
    const help = (spec: ExecutableCommandSpec) =>
      renderHelpPage(pluginCommandHelpPage(spec), { styled: false });
    expect(help(liveSpec())).toContain("--format (text, json, yaml, ndjson)");
    const collected = help(collectedSpec());
    expect(collected).toContain("--format (text, json, yaml)");
    expect(collected).not.toContain("ndjson");
  });

  test("JSON help for a live plugin command lists ndjson in its advertised formats", async () => {
    // Given
    const { io, context } = await invocation();
    const spec = liveSpec();
    const catalog = createPluginCommandCatalog({
      acquireGraph: () => Effect.succeed(graphFor(spec)),
      context,
    });

    // When
    expect(
      await tryPluginCommandHelp(spec.id, catalog, undefined, {
        ...DEFAULT_CLI_OUTPUT_SELECTION,
        resultFormat: "json",
      }),
    ).toBe(true);

    // Then
    expect(JSON.parse(io.stdout())).toMatchObject({
      result: { target: { canonicalId: spec.id, advertisedFormats: ["text", "json", "yaml", "ndjson"] } },
    });
  });

  test("the bundled descriptor table carries a module's live declaration for cold help", () => {
    const run = BUNDLED_COMMAND_DESCRIPTORS.find((descriptor) => descriptor.id === "schedule:run");
    const list = BUNDLED_COMMAND_DESCRIPTORS.find((descriptor) => descriptor.id === "schedule:list");
    expect(run?.streamingMode).toBe("live");
    expect(run?.flags.format?.options).toEqual([...commandResultFormats(run)]);
    expect(run?.flags.format?.options).toContain("ndjson");
    expect(list?.flags.format?.options).not.toContain("ndjson");
  });

  test.each(["json", "ndjson"] as const)(
    "--format=%s streams frames while the command runs and ends in one result frame",
    async (format) => {
      // Given: a live plugin command, recording stdout at the moment its run finishes.
      const { io, exitCodes, context } = await invocation();
      let atCompletion = "";
      const spec = liveSpec(() => {
        atCompletion = io.stdout();
      });

      // When
      expect(await dispatch(spec, format, context)).toBe(true);

      // Then: the streamed frame was on stdout before the command returned, and the
      // sequence ends in exactly one result frame carrying the result.
      expect(framesOf(atCompletion)).toEqual([{ _tag: "stdout", chunk: "first line\n" }]);
      const frames = framesOf(io.stdout());
      expect(frames.filter((frame) => frame._tag === "result")).toHaveLength(1);
      const terminal = frames.at(-1);
      expect(terminal?._tag).toBe("result");
      expect(terminal?._tag === "result" ? terminal.envelope : undefined).toMatchObject({
        ok: true,
        result: { done: true, sawSink: true },
      });
      expect(exitCodes.filter((code) => code !== 0)).toEqual([]);
    },
  );

  test("a command that does not stream refuses --format=ndjson before it runs", async () => {
    // Given
    const { io, exitCodes, context } = await invocation();
    let ran = false;
    const spec = collectedSpec(() => {
      ran = true;
    });

    // When
    expect(await dispatch(spec, "ndjson", context)).toBe(true);

    // Then: one result frame names the formats the command offers.
    const frames = framesOf(io.stdout());
    expect(frames).toHaveLength(1);
    expect(frames[0]?._tag === "result" ? frames[0].envelope : undefined).toMatchObject({
      ok: false,
      error: {
        _tag: "RendererSelectionError",
        message: expect.stringContaining("Allowed: text, json, yaml."),
      },
    });
    expect(exitCodes).toContain(2);
    expect(ran).toBe(false);
  });

  test("YAML collects instead of streaming: the run gets no sink", async () => {
    // Given
    const { io, context } = await invocation();

    // When
    expect(await dispatch(liveSpec(), "yaml", context)).toBe(true);

    // Then
    expect(Bun.YAML.parse(io.stdout())).toMatchObject({ ok: true, result: { done: true, sawSink: false } });
  });
});

describe("schedule:run failure output", () => {
  const scenario = makeScenarioProvider();
  const rootUrl = new URL("../../bin/lando.ts", import.meta.url).href;
  const bytes = (kind: "stdout" | "stderr", text: string) => ({
    kind,
    chunk: new TextEncoder().encode(text),
  });
  const serviceLayers = [scenario.hostServices];
  let cwd: string;

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "lando-failed-job-"));
    const schedule = [{ name: "failed", every: "@yearly", run: ["fixture"] }];
    const web = { type: "compose", image: "alpine:3.22", schedule };
    const app = { name: "demo", services: { web } };
    await Bun.write(join(cwd, ".lando.yml"), Bun.YAML.stringify(app, null, 2));
    const { context, io, exitCodes } = invocationAt(cwd);
    const host = { ...context, providerRegistry: scenario.layer, serviceLayers };
    await runCli({ argv: ["start"], rootUrl, context: host });
    expect(exitCodes.at(-1) ?? 0, io.stderr()).toBe(0);
  }, 20_000);
  afterAll(() => rm(cwd, { recursive: true, force: true }));

  const split = ["partial PASS", "WORD=fixture-secret", "partial PASSWORD=[redacted]"] as const;
  test.each([
    ["json", "a complete line before exit", "captured\n", "", "captured\n"],
    ["json", "an unterminated line at EOF", "last line", "", "last line"],
    ["json", "a redacted tail after exit", ...split],
    ["yaml", "redacted output in the failed result", ...split],
  ] as const)("%s retains %s", async (format, _, before, after, stdout) => {
    const { context, io, exitCodes } = invocationAt(cwd);
    let beforeEnd: string | undefined;
    const execStream = () =>
      Stream.concat(
        Stream.make(bytes("stdout", before), bytes("stderr", "detail\n"), { exitCode: 3 }),
        Stream.suspend(() => {
          // The CLI has consumed the exit status but has not yet received the tail or EOF.
          beforeEnd = io.stdout();
          return after ? Stream.make(bytes("stdout", after)) : Stream.empty;
        }),
      );
    const registry = await Effect.runPromise(RuntimeProviderRegistry.pipe(Effect.provide(scenario.layer)));
    const providerRegistry = Layer.succeed(RuntimeProviderRegistry, {
      ...registry,
      select: () => Effect.succeed({ ...scenario.provider, execStream }),
    });
    const argv = ["schedule:run", "failed", `--format=${format}`];
    await runCli({ argv, rootUrl, context: { ...context, providerRegistry, serviceLayers } });
    if (beforeEnd === undefined) throw new Error("schedule:run stopped reading at the exit status");
    expect(exitCodes).toEqual([3]);
    expect(io.stdout() + io.stderr()).not.toContain("fixture-secret");

    const result = { service: "web", name: "failed", exitCode: 3 };
    if (format === "yaml") {
      expect(beforeEnd).toBe("");
      expect(Bun.YAML.parse(io.stdout())).toMatchObject({
        ok: false,
        result: { ...result, stdout, stderr: "detail\n" },
      });
      return;
    }
    const pending = framesOf(beforeEnd);
    expect(pending.some((frame) => frame._tag === "result")).toBe(false);
    if (before.endsWith("\n")) expect(pending).toContainEqual({ _tag: "stdout", chunk: before });
    const frames = framesOf(io.stdout());
    const output = (tag: "stdout" | "stderr") =>
      frames.flatMap((frame) => (frame._tag === tag ? [frame.chunk] : [])).join("");
    expect(output("stdout")).toBe(stdout);
    expect(output("stderr")).toBe("detail\n");
    expect(frames.filter((frame) => frame._tag === "result")).toHaveLength(1);
    const terminal = frames.at(-1);
    expect(terminal).toMatchObject({ _tag: "result", envelope: { ok: false } });
    if (terminal?._tag === "result") expect(terminal.envelope.result).toEqual(result);
  });
});
