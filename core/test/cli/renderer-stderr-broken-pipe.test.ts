import { expect, test } from "bun:test";
import { resolve } from "node:path";

test.each(["before-narration", "mid-run", "stalled-live-write"] as const)(
  "closed stderr interrupts scopes with stdout open (%s)",
  async (scenario) => {
    // Given
    const script = `
      import { Effect, Layer } from "effect";
      import { EventService } from "@lando/sdk/services";
      import { createStdioRendererIO, installBrokenPipeExitPolicy } from "@lando/renderer/io";
      import { writeResultLine, writeDiagnosticLine } from "@lando/renderer/output";
      import { runWithRendererHandling } from "./core/src/cli/renderer-boundary.ts";
      import { stalledOutput } from "./core/test/cli/renderer-stalled-output.ts";
      installBrokenPipeExitPolicy();
      const scenario = ${JSON.stringify(scenario)};
      const stalled = scenario === "stalled-live-write" ? stalledOutput() : undefined;
      const stdin = new Response(Bun.stdin.stream()).text();
      let finalized = false;
      const running = runWithRendererHandling(Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => { finalized = true; }));
        if (stalled) {
          yield* (yield* EventService).publish({
            _tag: "message.info", body: "in-flight", timestamp: "2026-10-30T00:00:00.000Z"
          });
          yield* Effect.promise(() => stalled.started);
          process.stdout.write(stalled.chunks.join(""));
        } else {
          if (scenario === "mid-run") yield* writeDiagnosticLine("first narration");
          yield* writeResultLine("ready");
        }
        yield* Effect.promise(() => stdin);
        yield* writeDiagnosticLine("closed reader");
        yield* Effect.never;
      }).pipe(Effect.scoped), {
        runtime: Layer.empty, rendererMode: "plain", resultFormat: stalled ? "json" : "text",
        ...(stalled ? { streamingMode: "live", io: createStdioRendererIO(stalled.stream, process.stderr) } : {}),
        formatError: () => "UNEXPECTED DIAGNOSTIC"
      });
      await running;
      process.stdout.write("finalized=" + finalized + "\\n");
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: resolve(import.meta.dir, "../../.."),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    const chunks: Uint8Array[] = [];
    // Leave time to kill and reap a stuck child before Bun abandons the test.
    let waitingFor: string;
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      deadline.reject(new Error(`${scenario}: timed out waiting for ${waitingFor}`));
    }, 8000);
    const waitFor = <T>(phase: string, pending: T | Promise<T>) => {
      waitingFor = phase;
      return Promise.race([pending, deadline.promise]);
    };
    // When
    try {
      const first = await waitFor("stdout handshake", reader.read());
      if (first.done) throw new Error("child closed stdout before the handshake");
      chunks.push(first.value);
      const stderrReader = proc.stderr.getReader();
      if (scenario === "mid-run") {
        let initialNarration = "";
        const decoder = new TextDecoder();
        while (!initialNarration.includes("\n")) {
          const narration = await waitFor("first stderr narration", stderrReader.read());
          if (narration.done) throw new Error("child closed stderr before narration");
          initialNarration += decoder.decode(narration.value, { stream: true });
        }
        expect(initialNarration).toBe("first narration\n");
      }
      await waitFor("stderr reader cancellation", stderrReader.cancel());
      await waitFor("stdin close", proc.stdin.end());
      while (true) {
        const next = await waitFor("stdout EOF after closing stderr and stdin", reader.read());
        if (next.done) break;
        chunks.push(next.value);
      }
      const exitCode = await waitFor("child exit after stdout EOF", proc.exited);
      // Then
      const stdout = Buffer.concat(chunks).toString();
      expect(exitCode).toBe(141);
      if (scenario === "stalled-live-write") {
        const [frame, ...tail] = stdout.split("\n");
        expect(JSON.parse(frame ?? "")).toEqual({
          _tag: "event",
          event: "message.info",
          payload: {
            _tag: "message.info",
            body: "in-flight",
            timestamp: "2026-10-30T00:00:00.000Z",
          },
        });
        expect(tail).toEqual(["finalized=true", ""]);
      } else expect(stdout).toBe("ready\nfinalized=true\n");
    } finally {
      clearTimeout(timer);
      proc.kill("SIGKILL");
      await proc.exited;
      reader.releaseLock();
    }
  },
  10000,
);
