import { describe, expect, test } from "bun:test";
import { type LandoEvent, LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import { AbsolutePath } from "@lando/sdk/schema";
import type { LandoEvent as PublishedEvent } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree, startChildTaskId } from "@lando/sdk/task-progress";
import { Cause, Effect, Exit, Fiber, Schema } from "effect";

const collectPublisher = () => {
  const events: LandoEvent[] = [];
  return {
    events,
    publish: (event: PublishedEvent) =>
      Schema.is(LandoEventSchema)(event)
        ? Effect.sync(() => {
            events.push(event);
          })
        : Effect.die(new TypeError(`Unexpected event in task-progress test: ${event._tag}`)),
  };
};

const tags = (events: ReadonlyArray<LandoEvent>): ReadonlyArray<string> => events.map((event) => event._tag);

const byTag = <T extends LandoEvent["_tag"]>(events: ReadonlyArray<LandoEvent>, tag: T) =>
  events.filter((event): event is Extract<LandoEvent, { readonly _tag: T }> => event._tag === tag);

describe("@lando/sdk/task-progress controller", () => {
  test("prefixes child ids with the parent id when prefixChildIds is set", () => {
    expect(startChildTaskId("tree-a", "setup")).toBe("tree-a:setup");
  });

  test("leaves never-started children pending and marks the tree interrupted on interrupt", async () => {
    // Given: a tree whose only child never started.
    const publisher = collectPublisher();
    const parentId = "routes-app-1";
    const tree = makeTaskTree(publisher, {
      parentId,
      label: "Routes",
      children: [{ id: "apply", label: "Apply routes" }],
      prefixChildIds: true,
    });

    // When
    const fiber = Effect.runFork(
      runWithTaskTree(tree, () => Effect.never, {
        success: () => "routes applied",
        failure: "routes failed",
        interrupt: "routes interrupted",
      }),
    );
    await Effect.runPromise(Fiber.interrupt(fiber));

    // Then
    expect(tags(publisher.events)).toEqual(["task.tree.start", "task.tree.complete"]);
    expect(byTag(publisher.events, "task.tree.complete")[0]).toMatchObject({
      parentId,
      summary: "routes interrupted",
      succeeded: 0,
      failed: 0,
      outcome: "interrupted",
    });
  });

  test("fails started children without restarting them on failure", async () => {
    const publisher = collectPublisher();
    const parentId = "apply-app-1";
    const tree = makeTaskTree(publisher, {
      parentId,
      label: "Apply",
      children: [
        { id: "web", label: "Apply service web" },
        { id: "database", label: "Apply service database" },
        { id: "cache", label: "Apply service cache" },
      ],
    });

    const exit = await Effect.runPromiseExit(
      runWithTaskTree(
        tree,
        (active) =>
          Effect.gen(function* () {
            yield* active.startTask("web");
            yield* active.startTask("database");
            return yield* Effect.fail(new Error("apply rejected"));
          }),
        { success: () => "applied", failure: "apply failed", interrupt: "apply interrupted" },
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(byTag(publisher.events, "task.start").map((event) => event.taskId)).toEqual(["web", "database"]);
    expect(byTag(publisher.events, "task.fail").map((event) => event.taskId)).toEqual(["web", "database"]);
    // The never-started "cache" child gets neither task.start nor task.fail.
    expect(byTag(publisher.events, "task.tree.complete")[0]).toMatchObject({
      parentId,
      succeeded: 0,
      failed: 2,
      outcome: "failure",
    });
  });

  test("settles a defective task tree as failed and preserves the defect", async () => {
    const publisher = collectPublisher();
    const defect = new Error("unexpected task defect");
    const tree = makeTaskTree(publisher, {
      parentId: "defective-tree",
      label: "Apply",
      children: [
        { id: "web", label: "Apply web" },
        { id: "database", label: "Apply database" },
      ],
    });

    const exit = await Effect.runPromiseExit(
      runWithTaskTree(tree, (active) => active.startTask("web").pipe(Effect.andThen(Effect.die(defect))), {
        success: () => "applied",
        failure: "apply failed",
        interrupt: "apply interrupted",
      }),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
    expect(byTag(publisher.events, "task.fail").map((event) => event.taskId)).toEqual(["web"]);
    expect(byTag(publisher.events, "task.tree.complete")).toMatchObject([
      { parentId: "defective-tree", summary: "apply failed", succeeded: 0, failed: 1, outcome: "failure" },
    ]);
  });

  test("completes the tree once on success after children settle", async () => {
    const publisher = collectPublisher();
    const parentId = "file-sync-app-1";
    const setupId = startChildTaskId(parentId, "setup");
    const tree = makeTaskTree(publisher, {
      parentId,
      label: "File sync",
      children: [{ id: "setup", label: "Setup file-sync" }],
      prefixChildIds: true,
    });

    await Effect.runPromise(
      runWithTaskTree(
        tree,
        (active) =>
          Effect.gen(function* () {
            yield* active.startTask("setup");
            yield* active.detail(
              "setup",
              "stdout",
              "Completing deferred file-sync setup for accelerated mounts.",
            );
            yield* active.completeTask("setup", "setup complete");
          }),
        { success: () => "file-sync ready", failure: "file-sync failed", interrupt: "file-sync interrupted" },
      ),
    );

    expect(tags(publisher.events)).toEqual([
      "task.tree.start",
      "task.start",
      "task.detail",
      "task.complete",
      "task.tree.complete",
    ]);
    expect(byTag(publisher.events, "task.tree.start")[0]?.children).toEqual([
      { id: setupId, label: "Setup file-sync" },
    ]);
    expect(byTag(publisher.events, "task.detail")[0]).toMatchObject({
      taskId: setupId,
      stream: "stdout",
    });
    expect(byTag(publisher.events, "task.tree.complete")).toHaveLength(1);
    expect(byTag(publisher.events, "task.tree.complete")[0]).toMatchObject({
      parentId,
      succeeded: 1,
      failed: 0,
    });
    expect(byTag(publisher.events, "task.tree.complete")[0]?.outcome).toBeUndefined();
  });

  test("does not emit a second tree.complete when settle is repeated", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "apply-app-1",
      label: "Apply",
      children: [{ id: "web", label: "web" }],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web");
        yield* tree.completeTask("web");
        yield* tree.settleSuccess("applied");
        yield* tree.settleSuccess("applied");
        yield* tree.settleFailure("failed");
      }),
    );

    expect(byTag(publisher.events, "task.tree.complete")).toHaveLength(1);
  });

  test("measures durationMs from each child start, not shared tree elapsed", async () => {
    const publisher = collectPublisher();
    let now = 1_000;
    const tree = makeTaskTree(publisher, {
      parentId: "apply-app-1",
      label: "Apply",
      children: [
        { id: "web", label: "Apply service web" },
        { id: "database", label: "Apply service database" },
      ],
      now: () => now,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web");
        now = 1_400;
        yield* tree.startTask("database");
        now = 1_450;
        yield* tree.completeTask("web");
        yield* tree.completeTask("database");
        yield* tree.settleSuccess("applied");
      }),
    );

    const completed = byTag(publisher.events, "task.complete");
    const web = completed.find((event) => event.taskId === "web");
    const database = completed.find((event) => event.taskId === "database");
    expect(web?.durationMs).toBe(450);
    expect(database?.durationMs).toBe(50);
    expect(web?.durationMs).not.toBe(database?.durationMs);
    expect(byTag(publisher.events, "task.tree.complete")[0]?.durationMs).toBe(450);
  });

  test("publishes a skipped disposition without a summary and preserves legacy duration arguments", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "build",
      label: "Build",
      children: [
        { id: "web", label: "Web" },
        { id: "db", label: "Database" },
      ],
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web");
        yield* tree.completeTask("web", "web cached", 27);
        yield* tree.startTask("db");
        yield* tree.completeTask("db", undefined, 0, "skipped");
      }),
    );
    const [web, db] = byTag(publisher.events, "task.complete");
    expect(web).toMatchObject({ summary: "web cached", durationMs: 27 });
    expect(web).not.toHaveProperty("disposition");
    expect(db).toMatchObject({ disposition: "skipped", durationMs: 0 });
    expect(db).not.toHaveProperty("summary");
  });

  test("emits transcriptPath on startTask when provided", async () => {
    const publisher = collectPublisher();
    const transcriptPath = AbsolutePath.make("/tmp/lando/builds/web.log");
    const tree = makeTaskTree(publisher, {
      parentId: "build-app-1",
      label: "Build",
      children: [{ id: "web", label: "Build web" }],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web", { transcriptPath });
        yield* tree.completeTask("web");
        yield* tree.close("built");
      }),
    );

    expect(byTag(publisher.events, "task.start")[0]).toMatchObject({
      taskId: "web",
      transcriptPath,
    });
  });

  test("omits transcriptPath on startTask when not provided", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "build-app-1",
      label: "Build",
      children: [{ id: "web", label: "Build web" }],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web");
        yield* tree.completeTask("web");
        yield* tree.close("built");
      }),
    );

    expect(byTag(publisher.events, "task.start")[0]).toMatchObject({ taskId: "web" });
    expect("transcriptPath" in (byTag(publisher.events, "task.start")[0] ?? {})).toBe(false);
  });

  test("emits remediation on failTask when provided", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "tooling:php",
      label: "Tooling: php",
      children: [{ id: "appserver", label: "appserver" }],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("appserver");
        yield* tree.failTask("appserver", "failed with exit code 1", {
          exitCode: 1,
          remediation: "rerun with --verbose",
        });
        yield* tree.close("failed");
      }),
    );

    expect(byTag(publisher.events, "task.fail")[0]).toMatchObject({
      taskId: "appserver",
      exitCode: 1,
      remediation: "rerun with --verbose",
    });
    // Closing a tree with a failed child reports the tree as failed, not as an absent (successful) outcome.
    expect(byTag(publisher.events, "task.tree.complete")[0]).toMatchObject({ failed: 1, outcome: "failure" });
  });

  test("does not restart or re-complete an already settled child", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "apply-app-1",
      label: "Apply",
      children: [{ id: "web", label: "web" }],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* tree.start;
        yield* tree.startTask("web");
        yield* tree.startTask("web");
        yield* tree.completeTask("web", "done");
        yield* tree.completeTask("web", "again");
        yield* tree.failTask("web", "late fail");
        yield* tree.close("applied");
      }),
    );

    expect(byTag(publisher.events, "task.start")).toHaveLength(1);
    expect(byTag(publisher.events, "task.complete")).toHaveLength(1);
    expect(byTag(publisher.events, "task.fail")).toHaveLength(0);
  });

  test("derives the success summary from the work result", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "apply-app-1",
      label: "Apply",
      children: [{ id: "web", label: "web" }],
    });

    await Effect.runPromise(
      runWithTaskTree(tree, () => Effect.succeed(3), {
        success: (n) => `${n} done`,
        failure: "failed",
        interrupt: "interrupted",
      }),
    );

    expect(byTag(publisher.events, "task.tree.complete")).toMatchObject([{ summary: "3 done" }]);
  });

  test("does not build the success summary when the work fails", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "apply-app-1",
      label: "Apply",
      children: [{ id: "web", label: "web" }],
    });

    const exit = await Effect.runPromiseExit(
      runWithTaskTree(tree, () => Effect.fail(new Error("apply rejected")), {
        success: () => {
          throw new Error("success summary must not run on failure");
        },
        failure: "apply failed",
        interrupt: "apply interrupted",
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(byTag(publisher.events, "task.tree.complete")).toMatchObject([
      { summary: "apply failed", outcome: "failure" },
    ]);
  });
});

describe("@lando/sdk/task-progress warnTask", () => {
  test("publishes task.complete with a warn outcome and counts it as succeeded", async () => {
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "doctor",
      label: "doctor",
      children: [{ id: "provider", label: "provider" }],
    });

    await Effect.runPromise(
      runWithTaskTree(
        tree,
        (active) =>
          Effect.gen(function* () {
            yield* active.startTask("provider");
            yield* active.warnTask("provider", "provider · 2 warnings");
          }),
        { success: () => "doctor done", failure: "doctor failed", interrupt: "doctor interrupted" },
      ),
    );

    expect(tags(publisher.events)).toEqual([
      "task.tree.start",
      "task.start",
      "task.complete",
      "task.tree.complete",
    ]);
    expect(byTag(publisher.events, "task.complete")[0]).toMatchObject({
      taskId: "provider",
      summary: "provider · 2 warnings",
      outcome: "warn",
    });
    expect(byTag(publisher.events, "task.tree.complete")[0]).toMatchObject({ succeeded: 1, failed: 0 });
  });
});

describe("@lando/sdk/task-progress infoTask", () => {
  test("publishes an info completion and counts it as succeeded when the result is reader-owned", async () => {
    // Given
    const publisher = collectPublisher();
    const tree = makeTaskTree(publisher, {
      parentId: "checks",
      label: "Checks",
      children: [{ id: "web", label: "Web check" }],
    });

    // When
    await Effect.runPromise(
      runWithTaskTree(
        tree,
        (active) =>
          Effect.gen(function* () {
            yield* active.startTask("web");
            yield* active.infoTask("web", "HTTP 500");
          }),
        { success: () => "checked", failure: "checks failed", interrupt: "checks interrupted" },
      ),
    );

    // Then
    expect(byTag(publisher.events, "task.complete")).toMatchObject([
      { taskId: "web", outcome: "info", summary: "HTTP 500" },
    ]);
    expect(byTag(publisher.events, "task.tree.complete")).toMatchObject([{ succeeded: 1, failed: 0 }]);
  });
});
