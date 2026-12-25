import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolingCompileError } from "@lando/sdk/errors";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  RuntimeProviderRegistry,
  StreamFrameSink,
  type StreamFrameSinkFrame,
  ToolingEngine,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer } from "effect";
import { runTooling } from "../../src/operations/tooling.ts";
import { runBunShellTooling } from "../../src/operations/tooling-bun-script.ts";
import { approvedScriptFixture, scriptHostLayer, withScriptOutput } from "./tooling-bun-script-support.ts";

const frameText = (frame: StreamFrameSinkFrame) =>
  typeof frame.chunk === "string" ? frame.chunk : new TextDecoder().decode(frame.chunk);

test("emits both output streams before the script can finish", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-script-live-"));
  const gate = Promise.withResolvers<void>();
  const frames: StreamFrameSinkFrame[] = [];
  const sink = StreamFrameSink.of({
    emit: (frame) =>
      Effect.sync(() => {
        frames.push(frame);
        const stdout = frames
          .filter((entry) => entry._tag === "stdout")
          .map(frameText)
          .join("");
        const stderr = frames
          .filter((entry) => entry._tag === "stderr")
          .map(frameText)
          .join("");
        if (stdout.includes("first\n") && stderr.includes("diagnostic\n")) gate.resolve();
      }),
  });
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(
      join(root, ".lando/scripts/probe.bun.sh"),
      [
        "# ---",
        "# desc: Live probe",
        "# ---",
        'echo "<$1>"',
        "echo first",
        "echo diagnostic 1>&2",
        "echo second",
        "echo -n tail",
        "exit 3",
        "",
      ].join("\n"),
    );
    // When: the fixture cannot exit until its first stdout and stderr lines reach the sink.
    const result = await Effect.runPromise(
      withScriptOutput(
        runBunShellTooling({ name: "probe", input: { _tag: "RawArgv", argv: ["b c"] } }, root),
        (_env, args) => ({
          stdout: new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(`<${args[0]}>\nfirst\n`));
              await gate.promise;
              controller.enqueue(new TextEncoder().encode("second\ntail"));
              controller.close();
            },
          }),
          stderr: "diagnostic\n",
          finished: gate.promise.then(() => 3),
        }),
      ).pipe(
        Effect.provide(approvedScriptFixture(root)),
        Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
        Effect.provideService(StreamFrameSink, sink),
        Effect.timeout("5 seconds"),
      ),
    );
    // Then
    expect(result).toMatchObject({
      exitCode: 3,
    });
    expect(result).not.toHaveProperty("stdout");
    expect(result).not.toHaveProperty("stderr");
    expect(
      frames
        .filter((frame) => frame._tag === "stdout")
        .map(frameText)
        .join(""),
    ).toBe("<b c>\nfirst\nsecond\ntail");
    expect(
      frames
        .filter((frame) => frame._tag === "stderr")
        .map(frameText)
        .join(""),
    ).toBe("diagnostic\n");
  } finally {
    gate.resolve();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("returns nonzero script exits with both output streams intact", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-script-exit-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(
      join(root, ".lando/scripts/probe.bun.sh"),
      "# ---\n# desc: Exit probe\n# ---\necho first; echo second; echo diagnostic 1>&2; exit 3\n",
    );
    // When
    const result = await Effect.runPromise(
      withScriptOutput(runBunShellTooling({ name: "probe" }, root), () => ({
        stdout: "first\nsecond\n",
        stderr: "diagnostic\n",
        exitCode: 3,
      })).pipe(
        Effect.provide(approvedScriptFixture(root)),
        Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
      ),
    );
    // Then
    expect(result).toEqual({
      tool: "app:probe",
      service: ":host",
      exitCode: 3,
      stdout: "first\nsecond\n",
      stderr: "diagnostic\n",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["direct", "fallback"] as const)(
  "forwards positional args through the %s script path",
  async (path) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-script-args-"));
    try {
      await mkdir(join(root, ".lando/scripts"), { recursive: true });
      await writeFile(join(root, ".lando.yml"), "name: script-args\n");
      await writeFile(
        join(root, ".lando/scripts/probe.bun.sh"),
        '# ---\n# desc: Args probe\n# ---\necho "<$1>"; echo "<$2>"; echo "<$3>"; echo "<$4>"\n',
      );
      const options = {
        name: "probe",
        input: { _tag: "RawArgv" as const, argv: ["a", "b c", "literal[brackets]", "*.ts"] },
        cwd: root,
      };
      const fallbackLayer = Layer.mergeAll(
        testEnvironmentResolverLayer,
        scriptHostLayer,
        Layer.succeed(
          LandofileService,
          LandofileService.of({ discover: Effect.succeed(literalTestLandofile({ name: "script-args" })) }),
        ),
        Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.die("script must skip planning") })),
        Layer.succeed(
          ConfigService,
          ConfigService.of({ load: Effect.die("unused"), get: () => Effect.die("unused") }),
        ),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            list: Effect.die("unused"),
            select: () => Effect.die("unused"),
          }),
        ),
        Layer.succeed(ToolingEngine, ToolingEngine.of({ id: "unused", run: () => Effect.die("unused") })),
      );
      // When
      const result = await Effect.runPromise(
        withScriptOutput(
          path === "direct"
            ? runBunShellTooling(options, root).pipe(
                Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
              )
            : runTooling(options).pipe(Effect.provide(fallbackLayer)),
          (_env, args) => ({ stdout: args.map((arg) => `<${arg}>\n`).join("") }),
        ).pipe(Effect.provide(approvedScriptFixture(root))),
      );
      // Then
      expect(result).toMatchObject({ exitCode: 0, stdout: "<a>\n<b c>\n<literal[brackets]>\n<*.ts>\n" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("interrupts a running script without inventing a child exit", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-script-interrupt-"));
  const controller = new AbortController();
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(
      join(root, ".lando/scripts/slow.bun.sh"),
      ["# ---", "# desc: Sleep until interrupted", "# ---", "echo ready", ""].join("\n"),
    );
    // When
    const finished = Promise.withResolvers<number>();
    const exit = await Effect.runPromiseExit(
      withScriptOutput(runBunShellTooling({ name: "slow", signal: controller.signal }, root), () => ({
        stdout: "ready\n",
        finished: finished.promise,
        kill: () => finished.resolve(143),
      })).pipe(
        Effect.provide(approvedScriptFixture(root)),
        Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
        Effect.provideService(StreamFrameSink, {
          emit: (frame) =>
            Effect.sync(() => {
              if (frame._tag === "stdout") controller.abort();
            }),
        }),
        Effect.timeout("5 seconds"),
      ),
    );
    // Then
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects Bun Shell dialect gaps in a .bun.sh body before the script runs", async () => {
  // Given a script that uses unsupported braced expansion (positional $1 remains allowed)
  const root = await mkdtemp(join(tmpdir(), "lando-script-dialect-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    const body = ["# ---", "# desc: Dialect reject", "# ---", 'echo "${NAME}"', "echo ok", ""].join("\n");
    await writeFile(join(root, ".lando/scripts/probe.bun.sh"), body);
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runBunShellTooling({ name: "probe" }, root).pipe(
          Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
        ),
      ),
    );
    // Then
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected dialect rejection");
    expect(result.failure).toBeInstanceOf(ToolingCompileError);
    if (!(result.failure instanceof ToolingCompileError)) throw result.failure;
    expect(result.failure.tool).toBe("app:probe");
    expect(result.failure.message).toMatch(/probe\.bun\.sh:\d+:\d+:/);
    expect(result.failure.message).toContain("Bun Shell does not");
    expect(result.failure.message).not.toContain(body);
    expect(result.failure.remediation.length).toBeGreaterThan(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("allows positional $1 through $9 in a .bun.sh body", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-script-positional-ok-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(
      join(root, ".lando/scripts/probe.bun.sh"),
      '# ---\n# desc: Positional ok\n# ---\necho "<$1>"\n',
    );
    // When
    const result = await Effect.runPromise(
      withScriptOutput(
        runBunShellTooling({ name: "probe", input: { _tag: "RawArgv", argv: ["arg"] } }, root),
        (_env, args) => ({ stdout: `<${args[0]}>\n` }),
      ).pipe(
        Effect.provide(approvedScriptFixture(root)),
        Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
      ),
    );
    // Then
    expect(result).toMatchObject({ exitCode: 0, stdout: "<arg>\n" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { literalTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
