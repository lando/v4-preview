import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case";

const lando = resolve(import.meta.dirname, "../../../core/bin/lando.ts");
const secret = "terminal-canary-4738";

const terminalEnv = (testDir: string) => ({
  PATH: process.env.PATH,
  TERM: "xterm",
  LANDO_USER_CONF_ROOT: join(testDir, "config"),
  LANDO_USER_DATA_ROOT: join(testDir, "data"),
  LANDO_USER_CACHE_ROOT: join(testDir, "cache"),
  LANDO_SYSTEM_PLUGIN_ROOT: join(testDir, "plugins"),
});

const trustApp = async (cwd: string, env: ReturnType<typeof terminalEnv>) => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", lando, "app:trust", "--format=json"],
    cwd,
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  expect(await child.exited, output).toBe(0);
};

export const cases: readonly GuideCase[] = [
  {
    id: "app-local-service-feature",
    reason: "Plan the environment contributed by an app-local service feature (#2124).",
    tags: ["plugins", "authoring"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const plugins = join(context.testDir, ".lando", "plugins");
        const path = join(plugins, "demo");
        const name = "@acme/lando-plugin-demo";
        const version = "1.0.0";
        yield* Effect.promise(async () => {
          await mkdir(path, { recursive: true });
          await Promise.all([
            Bun.write(
              join(context.testDir, ".lando.yml"),
              "name: acme-demo\nservices:\n  web:\n    type: acme-example\n    image: alpine:3.22\n",
            ),
            Bun.write(join(plugins, "registry.json"), JSON.stringify({ [name]: { name, version, path } })),
            Bun.write(
              join(path, "package.json"),
              JSON.stringify({
                landoPlugin: {
                  name,
                  version,
                  api: 4,
                  entry: "index.ts",
                  contributes: { serviceTypes: ["acme-example"], serviceFeatures: ["acme.env"] },
                },
              }),
            ),
            Bun.write(
              join(path, "index.ts"),
              `import { Effect, Schema } from "effect";
const feature = {
  id: "acme.env",
  priority: 100,
  apply: (ctx) => Effect.sync(() => ctx.addEnv("ACME_MODE", "demo")),
};
export const serviceFeatures = new Map([[feature.id, feature]]);
export const serviceTypes = new Map([["acme-example", {
  id: "acme-example", name: "Acme Example", base: "lando", schema: Schema.Unknown,
  resolve: ({ service }) => Effect.succeed({
    base: "lando",
    normalizedConfig: service,
    features: [{ id: "service-lando.lando" }, { id: "acme.env" }],
  }),
}]]);
`,
            ),
          ]);
        });
        expect((yield* context.runCli("lando app:trust --format=json")).exitCode).toBe(0);
        const result = yield* context.runCli([
          "info",
          "--create-config",
          "--jq",
          '[.result.services[] | select(.service == "web") | .createConfig.environment[] | select(.name == "ACME_MODE") | .kind]',
        ]);
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(["literal"]);
      }),
  },
  {
    id: "command-run-output-shared-terminal",
    reason: "Mask a sensitive command flag split across stdout and stderr on a shared terminal.",
    tags: ["plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(async () => {
        const plugin = join(testDir, ".lando", "plugins", "guide");
        const name = "@acme/lando-plugin-terminal";
        const id = "fixture:terminal";
        await mkdir(plugin, { recursive: true });
        await Promise.all([
          Bun.write(join(testDir, ".lando.yml"), "name: terminal-guide\n"),
          Bun.write(
            join(plugin, "..", "registry.json"),
            JSON.stringify({ [name]: { name, version: "1.0.0", path: plugin } }),
          ),
          Bun.write(
            join(plugin, "package.json"),
            JSON.stringify({
              landoPlugin: {
                name,
                version: "1.0.0",
                api: 4,
                entry: "index.ts",
                contributes: { commands: [{ id, summary: "Write to both terminal streams" }] },
              },
            }),
          ),
          Bun.write(
            join(plugin, "index.ts"),
            `import { Renderer } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
const spec = {
  id: ${JSON.stringify(id)},
  namespace: "fixture",
  bootstrap: "app",
  flags: { sample: { type: "string", required: true, sensitive: true } },
  resultSchema: Schema.Void,
  run: ({ flags }) => Effect.gen(function* () {
    const { output } = yield* Renderer;
    yield* output.stdout("sample " + flags.sample.slice(0, 8));
    yield* output.stderr(new TextEncoder().encode(flags.sample.slice(8) + " end-sample\\n"));
  }),
};
export const commands = new Map([[spec.id, async () => spec]]);
`,
          ),
        ]);

        const env = terminalEnv(testDir);
        await trustApp(testDir, env);
        let output = Buffer.alloc(0);
        const received = Promise.withResolvers<void>();
        const child = Bun.spawn({
          cmd: [process.execPath, "--no-env-file", lando, id, `--sample=${secret}`],
          cwd: testDir,
          env,
          terminal: {
            cols: 160,
            rows: 30,
            data: (_terminal, chunk) => {
              output = Buffer.concat([output, chunk]);
              if (output.includes(" end-sample")) received.resolve();
            },
          },
        });
        const timedOut = Promise.withResolvers<"timeout">();
        const deadline = setTimeout(() => timedOut.resolve("timeout"), 20_000);
        try {
          const exit = await Promise.race([child.exited, timedOut.promise]);
          expect(exit, output.toString()).toBe(0);
          expect(await Promise.race([received.promise, timedOut.promise]), output.toString()).toBeUndefined();
          expect(output.toString()).toContain("sample [redacted] end-sample");
          expect(output.toString()).not.toContain(secret);
        } finally {
          clearTimeout(deadline);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          try {
            await child.exited;
          } finally {
            child.terminal?.close();
          }
        }
      }),
  },
  {
    id: "command-run-output-waits-for-prompt",
    reason: "Keep concurrent plugin output off the terminal until the prompt is answered (#3790).",
    tags: ["plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(async () => {
        const plugin = join(testDir, ".lando", "plugins", "guide");
        const name = "@acme/lando-plugin-prompt";
        const id = "fixture:prompt";
        await mkdir(plugin, { recursive: true });
        await Promise.all([
          Bun.write(join(testDir, ".lando.yml"), "name: prompt-guide\n"),
          Bun.write(
            join(plugin, "..", "registry.json"),
            JSON.stringify({ [name]: { name, version: "1.0.0", path: plugin } }),
          ),
          Bun.write(
            join(plugin, "package.json"),
            JSON.stringify({
              landoPlugin: {
                name,
                version: "1.0.0",
                api: 4,
                entry: "index.ts",
                contributes: { commands: [{ id, summary: "Ask while another fiber writes" }] },
              },
            }),
          ),
          Bun.write(
            join(plugin, "index.ts"),
            `import { InteractionService, Renderer } from "@lando/sdk/services";
import { Effect, Fiber, Schema } from "effect";
const spec = {
  id: ${JSON.stringify(id)},
  namespace: "fixture",
  bootstrap: "app",
  resultSchema: Schema.Void,
  run: () => Effect.scoped(Effect.gen(function* () {
    const interaction = yield* InteractionService;
    const { output } = yield* Renderer;
    const start = new Promise((resolve) => process.once("message", resolve));
    const sibling = yield* Effect.forkChild(Effect.gen(function* () {
      yield* Effect.promise(() => start);
      yield* output.stderr("sibling output\\n");
      process.send("submitted");
    }));
    yield* interaction.prompt({ name: "name", type: "text", message: "Project name" });
    yield* Fiber.join(sibling);
  })),
};
export const commands = new Map([[spec.id, async () => spec]]);
`,
          ),
        ]);
        const env = terminalEnv(testDir);
        await trustApp(testDir, env);
        let output = "";
        const promptShown = Promise.withResolvers<void>();
        const submitted = Promise.withResolvers<void>();
        const siblingShown = Promise.withResolvers<void>();
        const child = Bun.spawn({
          cmd: [process.execPath, "--no-env-file", lando, "--renderer=plain", id],
          cwd: testDir,
          env,
          ipc: (message) => {
            if (message === "submitted") submitted.resolve();
          },
          terminal: {
            cols: 160,
            rows: 30,
            data: (_terminal, chunk) => {
              output += Buffer.from(chunk).toString();
              if (output.includes("Project name: ")) promptShown.resolve();
              if (output.includes("sibling output")) siblingShown.resolve();
            },
          },
        });
        const timedOut = Promise.withResolvers<"timeout">();
        const deadline = setTimeout(() => timedOut.resolve("timeout"), 20_000);
        const terminal = child.terminal;
        try {
          if (terminal === undefined) throw new Error("The prompt fixture needs a PTY.");
          expect(await Promise.race([promptShown.promise, timedOut.promise]), output).toBeUndefined();
          child.send("write now");
          expect(await Promise.race([submitted.promise, timedOut.promise]), output).toBeUndefined();
          terminal.write("typed-answer\r");
          expect(await Promise.race([child.exited, timedOut.promise]), output).toBe(0);
          expect(await Promise.race([siblingShown.promise, timedOut.promise]), output).toBeUndefined();
          expect(output).toMatch(/Project name: typed-answer\r?\nsibling output/);
        } finally {
          clearTimeout(deadline);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          try {
            await child.exited;
          } finally {
            terminal?.close();
          }
        }
      }),
  },
  {
    id: "command-plugin-state",
    reason:
      "Plugin commands receive isolated PluginState buckets and shared/exclusive kernel operation locks across CLI and MCP.",
    tags: ["plugins", "authoring"],
    layer: "scenario",
    timeout: 300_000,
    run: (context) =>
      Effect.scoped(
        Effect.gen(function* () {
          const plugins = join(context.testDir, ".lando", "plugins");
          const alphaDir = join(plugins, "alpha");
          const betaDir = join(plugins, "beta");
          const alphaName = "@acme/lando-plugin-alpha";
          const betaName = "@acme/lando-plugin-beta";
          yield* Effect.promise(async () => {
            await mkdir(alphaDir, { recursive: true });
            await mkdir(betaDir, { recursive: true });
            await Promise.all([
              Bun.write(join(context.testDir, ".lando.yml"), "name: plugin-state-guide\n"),
              Bun.write(
                join(plugins, "registry.json"),
                JSON.stringify({
                  [alphaName]: { name: alphaName, version: "1.0.0", path: alphaDir },
                  [betaName]: { name: betaName, version: "1.0.0", path: betaDir },
                }),
              ),
              Bun.write(
                join(alphaDir, "package.json"),
                JSON.stringify({
                  landoPlugin: {
                    name: alphaName,
                    version: "1.0.0",
                    api: 4,
                    entry: "index.ts",
                    contributes: {
                      commands: [
                        { id: "alpha:lock", summary: "Acquire a plugin operation lock." },
                        { id: "alpha:hold", summary: "Hold a plugin lock until stopped." },
                        { id: "alpha:record", summary: "Write a plugin metadata record." },
                        { id: "alpha:none", summary: "Attempt PluginState at bootstrap none." },
                      ],
                    },
                  },
                }),
              ),
              Bun.write(
                join(alphaDir, "index.ts"),
                `import { raceJoined } from "@lando/sdk/command-result";
import { CommandStop, PluginState, StreamFrameSink } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";

const RecordSchema = Schema.Struct({ owner: Schema.String });
const waitForStdinEof = () =>
  new Promise<void>((resolve) => {
    if (process.stdin.readableEnded) {
      resolve();
      return;
    }
    process.stdin.resume();
    process.stdin.once("end", () => resolve());
    process.stdin.once("close", () => resolve());
  });

const lockSpec = {
  id: "alpha:lock",
  namespace: "alpha",
  bootstrap: "minimal",
  streamingMode: "live",
  flags: {
    key: { type: "string", required: true, description: "Lock key." },
    mode: { type: "string", description: "Optional lock mode (shared or exclusive)." },
    hold: { type: "boolean", description: "Hold the lock until stdin closes." },
  },
  resultSchema: Schema.Struct({
    key: Schema.String,
    mode: Schema.String,
    locked: Schema.Boolean,
  }),
  run: Effect.fn("Alpha.lock")(function* (input: {
    flags: { key: string; mode?: string; hold?: boolean };
  }) {
    const state = yield* PluginState;
    const sink = yield* Effect.serviceOption(StreamFrameSink);
    const lockOptions =
      input.flags.mode === undefined
        ? { timeoutMs: 0 }
        : { mode: input.flags.mode as "shared" | "exclusive", timeoutMs: 0 };
    return yield* state.withLock(
      input.flags.key,
      Effect.gen(function* () {
        if (input.flags.hold === true) {
          if (Option.isSome(sink)) {
            yield* sink.value.emit({ _tag: "stdout", kind: "record", chunk: "LOCKED" });
          }
          yield* Effect.promise(waitForStdinEof);
        }
        return {
          key: input.flags.key,
          mode: input.flags.mode ?? "default",
          locked: true,
        };
      }),
      lockOptions,
    );
  }),
};

const recordSpec = {
  id: "alpha:record",
  namespace: "alpha",
  bootstrap: "minimal",
  resultSchema: Schema.Struct({ owner: Schema.String }),
  run: Effect.fn("Alpha.record")(function* () {
    const state = yield* PluginState;
    const bucket = yield* state.open({
      key: "metadata.json",
      schema: RecordSchema,
      version: 1,
      lock: "advisory",
    });
    yield* bucket.set({ owner: "alpha" });
    return (yield* bucket.get) ?? { owner: "missing" };
  }),
};

const holdSpec = {
  id: "alpha:hold",
  namespace: "alpha",
  bootstrap: "minimal",
  streamingMode: "live",
  resultSchema: Schema.Struct({ released: Schema.Boolean }),
  run: Effect.fn("Alpha.hold")(function* () {
    const state = yield* PluginState;
    const stop = yield* CommandStop;
    const sink = yield* Effect.serviceOption(StreamFrameSink);
    return yield* state.withLock(
      "mcp-demo",
      Effect.gen(function* () {
        if (Option.isSome(sink)) {
          yield* sink.value.emit({ _tag: "stdout", kind: "record", chunk: "MCP_LOCKED" });
        }
        yield* raceJoined(Effect.never, stop.requested);
        return { released: true };
      }),
      { mode: "shared", timeoutMs: 0 },
    );
  }),
};

const noneSpec = {
  id: "alpha:none",
  namespace: "alpha",
  bootstrap: "none",
  resultSchema: Schema.Boolean,
  run: Effect.fn("Alpha.none")(function* () {
    const state = yield* PluginState;
    return yield* state.withLock("demo", Effect.succeed(true), { timeoutMs: 0 });
  }),
};

export const commands = new Map([
  [lockSpec.id, async () => lockSpec],
  [holdSpec.id, async () => holdSpec],
  [recordSpec.id, async () => recordSpec],
  [noneSpec.id, async () => noneSpec],
]);
`,
              ),
              Bun.write(
                join(betaDir, "package.json"),
                JSON.stringify({
                  landoPlugin: {
                    name: betaName,
                    version: "1.0.0",
                    api: 4,
                    entry: "index.ts",
                    contributes: {
                      commands: [
                        { id: "beta:lock", summary: "Acquire a plugin operation lock for beta." },
                        { id: "beta:record", summary: "Read beta metadata record." },
                      ],
                    },
                  },
                }),
              ),
              Bun.write(
                join(betaDir, "index.ts"),
                `import { PluginState } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

const RecordSchema = Schema.Struct({ owner: Schema.String });

const lockSpec = {
  id: "beta:lock",
  namespace: "beta",
  bootstrap: "minimal",
  flags: {
    key: { type: "string", required: true, description: "Lock key." },
  },
  resultSchema: Schema.Struct({ key: Schema.String, locked: Schema.Boolean }),
  run: Effect.fn("Beta.lock")(function* (input: { flags: { key: string } }) {
    const state = yield* PluginState;
    return yield* state.withLock(
      input.flags.key,
      Effect.succeed({ key: input.flags.key, locked: true }),
      { timeoutMs: 0 },
    );
  }),
};

const recordSpec = {
  id: "beta:record",
  namespace: "beta",
  bootstrap: "minimal",
  resultSchema: Schema.Struct({ existing: Schema.NullOr(RecordSchema) }),
  run: Effect.fn("Beta.record")(function* () {
    const state = yield* PluginState;
    const bucket = yield* state.open({
      key: "metadata.json",
      schema: RecordSchema,
      version: 1,
      lock: "advisory",
    });
    return { existing: yield* bucket.get };
  }),
};

export const commands = new Map([
  [lockSpec.id, async () => lockSpec],
  [recordSpec.id, async () => recordSpec],
]);
`,
              ),
            ]);
          });

          const runJson = (args: string) =>
            context.runCli(`lando ${args} --format=json`).pipe(
              Effect.map((run) => {
                const lines = run.stdout
                  .split("\n")
                  .map((line) => line.trim())
                  .filter((line) => line.length > 0);
                expect(lines.length, `stdout=${run.stdout}\nstderr=${run.stderr}`).toBeGreaterThan(0);
                const parsed = JSON.parse(lines.at(-1) ?? "");
                return {
                  exitCode: run.exitCode,
                  body: parsed?._tag === "result" ? parsed.envelope : parsed,
                };
              }),
            );

          expect((yield* runJson("app:trust")).exitCode).toBe(0);

          // 1. Shared reader holds "demo": another shared reader, another key, bucket metadata, and another plugin proceed; default exclusive writer fails.
          const sharedHolder = yield* context.startCli(
            "lando alpha:lock --key=demo --mode=shared --hold --format=ndjson",
            { stdin: "pipe" },
          );
          yield* sharedHolder.stdoutLine((line) => line.includes("LOCKED"), { timeoutMs: 90_000 });

          const secondReader = yield* runJson("alpha:lock --key=demo --mode=shared");
          expect(secondReader.exitCode).toBe(0);
          expect(secondReader.body).toMatchObject({
            ok: true,
            result: { key: "demo", mode: "shared", locked: true },
          });

          const blockedWriter = yield* runJson("alpha:lock --key=demo");
          expect(blockedWriter.exitCode).toBe(1);
          expect(blockedWriter.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
          });

          const otherKey = yield* runJson("alpha:lock --key=other");
          expect(otherKey.exitCode).toBe(0);

          const alphaBucket = yield* runJson("alpha:record");
          expect(alphaBucket.exitCode).toBe(0);
          expect(alphaBucket.body).toMatchObject({ ok: true, result: { owner: "alpha" } });

          const betaLock = yield* runJson("beta:lock --key=demo");
          expect(betaLock.exitCode).toBe(0);
          expect(betaLock.body).toMatchObject({ ok: true, result: { key: "demo", locked: true } });

          const betaBucket = yield* runJson("beta:record");
          expect(betaBucket.exitCode).toBe(0);
          expect(betaBucket.body).toMatchObject({ ok: true, result: { existing: null } });

          yield* sharedHolder.closeInput;
          const sharedDone = yield* sharedHolder.result;
          expect(sharedDone.exitCode, sharedDone.stderr).toBe(0);

          // 2. Default exclusive writer holds "demo": both shared readers and exclusive writers fail until it exits.
          const exclusiveHolder = yield* context.startCli(
            "lando alpha:lock --key=demo --hold --format=ndjson",
            { stdin: "pipe" },
          );
          yield* exclusiveHolder.stdoutLine((line) => line.includes("LOCKED"), { timeoutMs: 90_000 });

          const blockedReader = yield* runJson("alpha:lock --key=demo --mode=shared");
          expect(blockedReader.exitCode).toBe(1);
          expect(blockedReader.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
          });

          const blockedSecondWriter = yield* runJson("alpha:lock --key=demo");
          expect(blockedSecondWriter.exitCode).toBe(1);
          expect(blockedSecondWriter.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
          });

          yield* exclusiveHolder.closeInput;
          const exclusiveDone = yield* exclusiveHolder.result;
          expect(exclusiveDone.exitCode, exclusiveDone.stderr).toBe(0);

          const afterRelease = yield* runJson("alpha:lock --key=demo");
          expect(afterRelease.exitCode).toBe(0);

          // 3. MCP tool call holds a shared PluginState lock and releases it when the client closes stdin.
          const mcp = yield* context.startCli("lando mcp --allow alpha:hold --allow alpha:none", {
            stdin: "pipe",
          });
          yield* mcp.write(
            [
              '{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"guide","version":"1"}}}',
              '{"jsonrpc":"2.0","method":"notifications/initialized"}',
              '{"jsonrpc":"2.0","id":"none","method":"tools/call","params":{"name":"alpha:none","arguments":{}}}',
              '{"jsonrpc":"2.0","id":"hold","method":"tools/call","params":{"name":"alpha:hold","arguments":{},"_meta":{"progressToken":"hold-lock"}}}',
              "",
            ].join("\n"),
          );
          yield* mcp.stdoutLine((line) => line.includes("MCP_LOCKED"), { timeoutMs: 90_000 });

          const blockedByMcp = yield* runJson("alpha:lock --key=mcp-demo");
          expect(blockedByMcp.exitCode).toBe(1);
          expect(blockedByMcp.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
            lockFailure: "timeout",
          });

          const sharedWithMcp = yield* runJson("alpha:lock --key=mcp-demo --mode=shared");
          expect(sharedWithMcp.exitCode).toBe(0);

          yield* mcp.closeInput;
          const mcpDone = yield* mcp.result;
          expect(mcpDone.exitCode, mcpDone.stderr).toBe(0);
          expect(mcpDone.stdout).toContain('"released":true');
          expect(mcpDone.stdout).toContain('"reason":"io"');

          const afterMcpRelease = yield* runJson("alpha:lock --key=mcp-demo");
          expect(afterMcpRelease.exitCode).toBe(0);

          // 4. Invalid lock mode, unsafe key, and bootstrap "none" fail closed with structured reasons.
          const invalidMode = yield* runJson("alpha:lock --key=demo --mode=upgrade");
          expect(invalidMode.exitCode).toBe(1);
          expect(invalidMode.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
            lockFailure: "invalid",
          });

          const unsafeKey = yield* runJson("alpha:lock --key=..");
          expect(unsafeKey.exitCode).toBe(1);
          expect(unsafeKey.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "path",
          });

          const bootstrapNone = yield* runJson("alpha:none");
          expect(bootstrapNone.exitCode).toBe(1);
          expect(bootstrapNone.body.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "io",
          });
        }),
      ),
  },
];
