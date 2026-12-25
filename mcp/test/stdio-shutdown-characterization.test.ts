import { expect, test } from "bun:test";
import { McpService } from "@lando/mcp/service";
import { startStdioClient } from "@lando/mcp/testing";
import type { LandoEvent } from "@lando/sdk/services";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { testAppGenerations } from "../src/testing.ts";
import { eventLayer, serverLayer, startServer } from "./server";

test("EOF closes after completed correlated requests without additional replies", async () => {
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given completed requests and their full output before EOF.
        const client = yield* startServer();
        const first = yield* client.request("tools/list");
        const second = yield* client.request("resources/list");
        const beforeClose = yield* client.messages;
        // When EOF closes the session.
        yield* client.close;
        const exit = yield* Fiber.await(client.fiber);
        return { first, second, exit, beforeClose, messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(serverLayer())),
  );
  // Then completed replies remain intact and shutdown adds no output.
  expect(observed.first).toMatchObject({ result: { tools: [] } });
  // Every session advertises the static diagnostics resource, even with no app commands.
  expect(observed.second).toMatchObject({ result: { resources: [{ uri: "lando://diagnostics" }] } });
  expect(observed.exit._tag).toBe("Success");
  expect(observed.messages).toEqual(observed.beforeClose);
  expect(observed.messages.filter((message) => message.id === observed.first.id)).toHaveLength(1);
  expect(observed.messages.filter((message) => message.id === observed.second.id)).toHaveLength(1);
});

for (const shutdown of ["EOF", "interrupt"] as const) {
  test(`${shutdown} ${shutdown === "EOF" ? "drains in-flight and semaphore-waiting work" : "interrupts in-flight work and cancels semaphore-waiting work"} before serve returns`, async () => {
    const executed: string[] = [];
    const finalized: string[] = [];
    const events: LandoEvent[] = [];
    let runtimeReleased = 0;
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const spec = {
            id: "app:exec",
            summary: "Block",
            resultSchema: Schema.Struct({ done: Schema.Boolean }),
            run: () =>
              Effect.sync(() => {
                executed.push("app:exec");
              }).pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.andThen(Deferred.await(release)),
                Effect.as({ done: true }),
                Effect.ensuring(
                  Effect.yieldNow.pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        finalized.push("app:exec");
                      }),
                    ),
                  ),
                ),
              ),
          };
          const service = yield* McpService.pipe(
            Effect.provide(
              serverLayer({
                commandEntries: [{ kind: "command" as const, spec }],
                defaultAllowlist: [spec.id],
                apps: testAppGenerations(
                  Layer.effectDiscard(
                    Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        runtimeReleased++;
                      }),
                    ),
                  ),
                ),
              }).pipe(Layer.provide(eventLayer(events))),
            ),
          );
          const client = yield* startStdioClient(service.serve({ transport: "stdio", maxConcurrent: 1 }));
          yield* client.sendRequest("tools/call", { name: spec.id }, "running");
          yield* Deferred.await(started);
          yield* client.sendRequest("tools/call", { name: spec.id }, "waiting");
          yield* client.request("ping");
          if (shutdown === "EOF") {
            // Given stdin has ended, the session stays open while either call is unfinished.
            yield* client.close;
            yield* Effect.yieldNow;
            expect(client.fiber.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(release, undefined);
          } else yield* Fiber.interrupt(client.fiber);
          const exit = yield* Fiber.await(client.fiber);
          return { exit, messages: yield* client.messages };
        }),
      ),
    );
    const replies = observed.messages.filter(
      (message) => message.id === "running" || message.id === "waiting",
    );
    expect(runtimeReleased).toBe(1);
    if (shutdown === "EOF") {
      // Then both calls run to completion, are answered exactly once, and publish normal events.
      expect(observed.exit._tag).toBe("Success");
      expect(executed).toEqual(["app:exec", "app:exec"]);
      expect(finalized).toEqual(["app:exec", "app:exec"]);
      expect(replies.map((message) => message.id).sort()).toEqual(["running", "waiting"]);
      expect(replies).toEqual([
        expect.objectContaining({ result: expect.objectContaining({ isError: false }) }),
        expect.objectContaining({ result: expect.objectContaining({ isError: false }) }),
      ]);
      expect(events.filter((event) => event._tag === "post-mcp-call")).toEqual([
        expect.objectContaining({ outcome: "success" }),
        expect.objectContaining({ outcome: "success" }),
      ]);
    } else {
      expect(observed.exit._tag).toBe("Failure");
      expect(executed).toEqual(["app:exec"]);
      expect(finalized).toEqual(["app:exec"]);
      expect(replies).toEqual([]);
      expect(events.filter((event) => event._tag === "post-mcp-call")).toEqual([
        expect.objectContaining({ outcome: "failure", failureDetail: "Interrupted" }),
        expect.objectContaining({ outcome: "failure", failureDetail: "Interrupted" }),
      ]);
    }
  });
}
