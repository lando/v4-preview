import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { TaskStartEvent, TaskTreeStartEvent } from "@lando/sdk/events";
import { AbsolutePath } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { createLiveRegionController } from "../src/opentui/live-region-controller.ts";
import type { LiveRegionSpoolFactory } from "../src/opentui/live-region-spool.ts";
import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";
import { createCapturingStdout, makeLiveRegionFixture } from "./live-region-test-kit.ts";

const timestamp = "2026-07-17T12:00:00.000Z";
const deferredBody = (prefix: string): string =>
  Array.from({ length: 3_000 }, (_, index) => `${prefix}-${index}-${"x".repeat(100)}`).join("\n");

const verifyAsyncDrain = async (): Promise<void> => {
  // given
  const firstSpoolAppend = Promise.withResolvers<void>();
  const firstSpoolRead = Promise.withResolvers<void>();
  const allowFirstSpoolRead = Promise.withResolvers<void>();
  const secondSpoolAppend = Promise.withResolvers<void>();
  const secondSpoolRemove = Promise.withResolvers<void>();
  const allowSecondSpoolRemove = Promise.withResolvers<void>();
  let secondSpoolRemoved = false;
  const writes: string[] = [];
  const runningFrame = Promise.withResolvers<void>();
  let observedRunningFrame = false;
  const observePaint = (): void => {
    // The pending tree also displays the task label; wait for the running frame itself.
    if (observedRunningFrame || !writes.join("").includes("1/1 running")) return;
    observedRunningFrame = true;
    runningFrame.resolve();
  };
  const fixture = makeLiveRegionFixture();
  const spoolFactory: LiveRegionSpoolFactory = (() => {
    let spoolCount = 0;
    return () => {
      const spoolIndex = spoolCount;
      spoolCount += 1;
      const lines: string[] = [];
      return {
        append: (line) => {
          lines.push(line);
          if (spoolIndex === 0) firstSpoolAppend.resolve();
          if (spoolIndex === 1) secondSpoolAppend.resolve();
        },
        readLines: async () => {
          if (spoolIndex === 0) {
            firstSpoolRead.resolve();
            await allowFirstSpoolRead.promise;
          }
          return [...lines];
        },
        remove: async () => {
          if (spoolIndex !== 1) return;
          secondSpoolRemove.resolve();
          await allowSecondSpoolRemove.promise;
          secondSpoolRemoved = true;
        },
      };
    };
  })();
  const io = {
    ...createBufferedRendererIO({ isTTY: true, terminalColumns: 80, terminalRows: 24 }),
    externalOutputStream: process.stdout,
  };
  let controller: Awaited<ReturnType<typeof createLiveRegionController>> | undefined;

  // when
  const scopeClosed = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* events.publish(
          Schema.decodeUnknownSync(TaskTreeStartEvent)({
            _tag: "task.tree.start",
            parentId: "build",
            label: "Building",
            children: [{ id: "web", label: "web" }],
            timestamp,
          }),
        );
        yield* events.publish(
          Schema.decodeUnknownSync(TaskStartEvent)({
            _tag: "task.start",
            taskId: "web",
            parentId: "build",
            label: "web",
            transcriptPath: AbsolutePath.make("/tmp/lando/builds/web.log"),
            timestamp,
          }),
        );
        yield* Effect.promise(() => runningFrame.promise).pipe(Effect.timeout("4 seconds"));
        const live = controller;
        if (live === undefined) throw new Error("live region controller was not created");
        yield* Effect.promise(() => live.enterFullTail());
        live.commitScrollback(deferredBody("old"));
        yield* Effect.promise(() => firstSpoolAppend.promise);

        const exiting = live.exitFullTail();
        yield* Effect.promise(() => firstSpoolRead.promise);
        live.commitScrollback("new-after-collapse");
        yield* Effect.yieldNow;
        allowFirstSpoolRead.resolve();
        yield* Effect.promise(() => exiting);

        yield* Effect.promise(() => live.enterFullTail());
        live.commitScrollback(deferredBody("dispose"));
        yield* Effect.promise(() => secondSpoolAppend.promise);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            makeLandoEventConsumer(io, {
              createLiveRegion: async (options) => {
                const created = await createLiveRegionController(
                  { ...options, stdout: createCapturingStdout(writes, observePaint) },
                  {
                    loadModule: async () => fixture.module,
                    createRenderer: async () => fixture.renderer,
                    spool: spoolFactory,
                  },
                );
                controller = created;
                return created;
              },
            }),
            LandoEventService.layer,
          ),
        ),
      ),
    ),
  );
  await secondSpoolRemove.promise;
  const closedBeforeRemove = await Promise.race([scopeClosed.then(() => true), Promise.resolve(false)]);
  allowSecondSpoolRemove.resolve();
  await scopeClosed;

  // then
  const output = writes.join("");
  const oldIndex = output.indexOf("old-0-");
  const newIndex = output.indexOf("new-after-collapse");
  expect(oldIndex).toBeGreaterThanOrEqual(0);
  expect(newIndex).toBeGreaterThan(oldIndex);
  expect(closedBeforeRemove).toBe(false);
  expect(secondSpoolRemoved).toBe(true);
};

test("collapse drains deferred output before later output and scope close awaits spool disposal", async () => {
  if (process.env.LANDO_TEST_ASYNC_DRAIN_CHILD === "1") {
    await verifyAsyncDrain();
    return;
  }

  // A previous test can cache the real OpenTUI module in this process. The
  // fixture injects a fake module and needs a fresh process for that contract.
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-orphans", "test", import.meta.path],
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, LANDO_TEST_ASYNC_DRAIN_CHILD: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
  expect(stderr).toMatch(/1 pass\s*\n\s*0 fail/u);
});
