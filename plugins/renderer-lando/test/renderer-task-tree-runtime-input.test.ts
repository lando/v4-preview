import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { type LandoEvent, TaskDetailEvent, TaskStartEvent, TaskTreeStartEvent } from "@lando/sdk/events";
import { AbsolutePath } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Queue, Schema } from "effect";

import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";

class FakeLiveRegion {
  constructor(private readonly taskCount: number) {}
  readonly running = Promise.withResolvers<void>();
  setFooter(lines: ReadonlyArray<string>): void {
    if (lines.some((line) => line.includes(`${this.taskCount}/${this.taskCount} running`)))
      this.running.resolve();
  }
  clearFooter(): void {}
  commitScrollback(): void {}
  rememberScrollback(): void {}
  requestLive(): void {}
  dropLive(): void {}
  resize(): void {}
  enterFullTail(): void {}
  exitFullTail(): Promise<void> {
    return Promise.resolve();
  }
  reset(): void {}
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

const substrateIo = (base: ReturnType<typeof createBufferedRendererIO>) => ({
  ...base,
  externalOutputStream: process.stdout,
});

const ts = "2026-05-19T12:00:00.000Z";

const treeStart = (parentId: string, label: string, children: ReadonlyArray<string>): LandoEvent =>
  Schema.decodeUnknownSync(TaskTreeStartEvent)({
    _tag: "task.tree.start",
    parentId,
    label,
    children: children.map((id) => ({ id, label: id })),
    timestamp: ts,
  });

const taskStart = (taskId: string, label: string, parentId: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskStartEvent)({
    _tag: "task.start",
    taskId,
    parentId,
    label,
    transcriptPath: AbsolutePath.make(`/tmp/lando/builds/${taskId}.log`),
    timestamp: ts,
  });

const detail = (taskId: string, line: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskDetailEvent)({
    _tag: "task.detail",
    taskId,
    stream: "stdout",
    line,
    timestamp: ts,
  });

const transcriptReader = {
  open: (_path: typeof AbsolutePath.Type, _onChange: Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.succeed({
        read: () => Effect.succeed({ lines: [] }),
      }),
      () => Effect.void,
    ),
};

describe("lando renderer (TTY keybindings)", () => {
  test("Enter expands the focused task and publishes task.detail.expand; Esc collapses and publishes task.detail.collapse", async () => {
    const base = createBufferedRendererIO({ isTTY: true, terminalRows: 40 });
    const io = substrateIo(base);
    const region = new FakeLiveRegion(1);

    const program = Effect.gen(function* () {
      const svc = yield* EventService;
      const collector = yield* svc.subscribeQueue;

      yield* svc.publish(treeStart("build", "Building", ["a"]));
      yield* svc.publish(taskStart("a", "step a", "build"));
      for (let n = 0; n < 10; n += 1) yield* svc.publish(detail("a", `line-${n}`));
      yield* Effect.promise(() => region.running.promise);
      yield* Queue.clear(collector);

      base.injectKey("\r");
      const expand = yield* Queue.take(collector);
      base.injectKey("\x1b");
      const collapse = yield* Queue.take(collector);
      return [expand, collapse, ...(yield* Queue.clear(collector))];
    });

    const layer = Layer.provideMerge(
      makeLandoEventConsumer(io, {
        createLiveRegion: () => Promise.resolve(region),
        transcriptReader,
      }),
      LandoEventService.layer,
    );
    const published = await Effect.runPromise(
      Effect.scoped(program.pipe(Effect.timeout("2 seconds"), Effect.provide(layer))),
    );

    expect(published).toMatchObject([
      { _tag: "task.detail.expand", taskId: "a" },
      { _tag: "task.detail.collapse", taskId: "a" },
    ]);
  });

  test.each(["\x03", "a\x03", "\x03\r", "\x03\x1b[B"])(
    "Ctrl-C raises exactly one interrupt without publishing a tree key action: %p",
    async (raw) => {
      const base = createBufferedRendererIO({ isTTY: true, terminalRows: 40 });
      const io = substrateIo(base);
      const tasks = ["a", "b", "c"];
      const region = new FakeLiveRegion(tasks.length);
      let interrupts = 0;
      const program = Effect.gen(function* () {
        const svc = yield* EventService;
        const collector = yield* svc.subscribeQueue;
        yield* svc.publish(treeStart("build", "Building", tasks));
        for (const task of tasks) yield* svc.publish(taskStart(task, `step ${task}`, "build"));
        yield* Effect.promise(() => region.running.promise);
        yield* Queue.clear(collector);

        base.injectKey(raw);
        // A subsequent Down + Enter must be the first action and target the second task.
        base.injectKey("\x1b[B");
        base.injectKey("\r");
        return [yield* Queue.take(collector), ...(yield* Queue.clear(collector))];
      });
      const layer = Layer.provideMerge(
        makeLandoEventConsumer(io, {
          createLiveRegion: () => Promise.resolve(region),
          transcriptReader,
          raiseInterrupt: () => {
            interrupts += 1;
          },
        }),
        LandoEventService.layer,
      );

      const published = await Effect.runPromise(
        Effect.scoped(program.pipe(Effect.timeout("2 seconds"), Effect.provide(layer))),
      );

      expect(interrupts).toBe(1);
      expect(published).toMatchObject([{ _tag: "task.detail.expand", taskId: "b" }]);
    },
  );
});
