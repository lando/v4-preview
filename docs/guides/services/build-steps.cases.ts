import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "cached-app-progress",
    reason:
      "Repeated starts report app step reuse in events and plain progress while the default renderer leaves the quiet build out.",
    tags: ["service", "build"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: cached-app-progress
services:
  web:
    type: "node:22"
    build:
      app:
        - echo ready
`,
          ),
        );
        const taskId = "web:app:authored-app:1";
        const first = yield* context.runCli("lando start --format=json");
        expect(first.exitCode, first.stderr).toBe(0);
        const ran = first.events.find((event) => event._tag === "task.complete" && event.taskId === taskId);
        expect(ran).toBeDefined();
        expect(ran).not.toHaveProperty("disposition");

        const warm = yield* context.runCli("lando start --format=json");
        expect(warm.exitCode, warm.stderr).toBe(0);
        const frames = warm.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(frames).toContainEqual(
          expect.objectContaining({
            event: "task.complete",
            payload: expect.objectContaining({ taskId, disposition: "cached" }),
          }),
        );
        expect(warm.events).toContainEqual(
          expect.objectContaining({
            _tag: "build-step-skip",
            phase: "app",
            serviceName: "web",
            cached: true,
            reason: "up-to-date",
          }),
        );

        const quiet = yield* context.runCli("lando start");
        expect(quiet.exitCode, quiet.stderr).toBe(0);
        expect(quiet.events).toContainEqual(
          expect.objectContaining({ _tag: "task.complete", taskId, disposition: "cached" }),
        );
        expect(quiet.stderr).not.toContain(taskId);
        const plain = yield* context.runCli("lando start --renderer=plain");
        expect(plain.exitCode, plain.stderr).toBe(0);
        expect(plain.stderr).toContain(`[${taskId}] ✓ complete: web cached`);
      }),
  },
];
