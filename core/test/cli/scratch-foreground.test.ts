import { describe, expect, test } from "bun:test";
import { AbsolutePath } from "@lando/core/schema";
import { CommandStop, ScratchAppService } from "@lando/sdk/services";
import { Effect, Fiber } from "effect";

import {
  renderScratchStartResult,
  scratchStart,
  scratchStartOptionsFromInput,
  waitForAbortSignal,
} from "../../src/cli/commands/scratch.ts";

const fakeHandle = {
  id: "scratch-demo-abc123",
  app: { kind: "scratch", id: "scratch-demo-abc123", root: AbsolutePath.make("/x") },
} as const;

describe("scratch start foreground signal handling", () => {
  test("waitForAbortSignal resolves immediately for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const completed = await Effect.runPromise(waitForAbortSignal(controller.signal).pipe(Effect.as("done")));
    expect(completed).toBe("done");
  });

  test("waitForAbortSignal resolves once the signal aborts mid-wait", async () => {
    const controller = new AbortController();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          waitForAbortSignal(controller.signal).pipe(Effect.as("aborted")),
        );
        yield* Effect.sync(() => controller.abort());
        return yield* Fiber.join(fiber);
      }),
    );
    expect(result).toBe("aborted");
  });

  test("scratchStartOptionsFromInput threads the OCLIF abort signal", () => {
    const controller = new AbortController();
    const options = scratchStartOptionsFromInput({ flags: { fork: true }, signal: controller.signal });
    expect(options.signal).toBe(controller.signal);
  });

  test("a stop requested before start still acquires the scratch, then destroys it and returns", async () => {
    // Given a host that has already requested a stop.
    const steps: string[] = [];
    const unexpected = Effect.die(new Error("Expected only foreground acquisition"));
    const scratch = ScratchAppService.of({
      kind: "scratch",
      root: unexpected,
      ensureRoot: unexpected,
      synthesizeId: () => unexpected,
      paths: () => unexpected,
      acquire: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            steps.push("acquired");
            return fakeHandle;
          }),
          () => Effect.sync(() => steps.push("destroyed")),
        ),
      resolveById: () => unexpected,
      info: () => unexpected,
      list: () => unexpected,
      start: () => unexpected,
      stop: () => unexpected,
      destroy: () => unexpected,
      gc: () => unexpected,
    });
    // When a foreground scratch starts.
    const result = await Effect.runPromise(
      scratchStart({ fork: true }).pipe(
        Effect.provideService(ScratchAppService, scratch),
        Effect.provideService(CommandStop, { requested: Effect.void }),
      ),
    );
    // Then acquisition completes, the scope destroys the scratch, and the foreground result returns.
    expect(steps).toEqual(["acquired", "destroyed"]);
    expect(result).toEqual({ handle: fakeHandle, detached: false, rendered: true });
  });

  test("renderScratchStartResult suppresses output for an already-rendered foreground result", () => {
    expect(renderScratchStartResult({ handle: fakeHandle, detached: false, rendered: true })).toBeUndefined();
  });

  test("renderScratchStartResult renders the bare id for a detached result", () => {
    expect(renderScratchStartResult({ handle: fakeHandle, detached: true })).toBe(fakeHandle.id);
  });
});
