import { expect, test } from "bun:test";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LandoEvent } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { openLocalWorkspaceReads, openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { services } from "./activation-crash-child.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";
import { claim, workspace } from "./removal-fixture.ts";

const crash = (parent: string, method: "create" | "start") => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "../../../scripts/test-preload.ts"),
      join(import.meta.dir, "activation-crash-child.ts"),
      parent,
      method,
    ],
    { timeout: 15_000 },
  );
  expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
};

test.skipIf(process.platform === "win32").each([
  ["create", "same request"],
  ["start", "same request"],
  ["start", "fresh start"],
] as const)(
  "a killed workspace:%s can finish with %s",
  (method, retry) =>
    withLocalFixture({ services, routes: false }, async (fixture) => {
      const { parent } = fixture;
      await Effect.runPromise(fixture.saveRuntime);
      if (method === "start") {
        await Effect.runPromise(
          fixture.provide(
            Effect.gen(function* () {
              const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
              yield* local.create({ name: workspace, ...claim });
              yield* local.stop({ workspace });
            }),
          ),
        );
      }
      crash(parent, method);

      const events: string[] = [];
      const onEvent = (event: LandoEvent) => void events.push(event._tag);
      await withLocalFixture({ parent, services, routes: false, onEvent }, async (next) => {
        await Effect.runPromise(
          next.provide(
            Effect.gen(function* () {
              const reads = yield* openLocalWorkspaceReads(next.projectRoot);
              const { pending, workspace: row, next: actions } = yield* reads.status(workspace);
              if (pending === undefined) throw new Error("Expected the interrupted request.");
              const completed = method === "create" ? ["checkout"] : [];
              expect(row?.state).toBe("partial");
              expect(pending).toMatchObject({
                method,
                delivery: "unfinished",
                completed,
              });
              expect(actions).toContainEqual(
                expect.objectContaining({
                  kind: "resume",
                  id: `apps:workspace:${method}`,
                  flags: { request: pending.requestId },
                }),
              );
              const local = yield* openLocalWorkspaces(yield* whereAmI(next.projectRoot));
              const fresh = retry === "fresh start";
              const { receipt } = fresh
                ? yield* local.start({ workspace, ttlMs: 120_000, waitMs: 5_000 })
                : yield* local[method]({ requestId: pending.requestId });
              expect(receipt).toMatchObject({
                delivery: "settled",
                completed: fresh ? ["activate"] : [...completed, "activate"],
                workspace: {
                  state: "running",
                  generation: fresh ? 4 : method === "create" ? 1 : 3,
                  claim,
                },
              });
              if (fresh) expect(receipt.requestId).not.toBe(pending.requestId);
              else expect(receipt.requestId).toBe(pending.requestId);
              if (method === "start") {
                const { expiresAt, observedAt } = receipt.workspace ?? {};
                if (expiresAt === undefined || observedAt === undefined)
                  throw new Error("Expected a new expiry from the interrupted start's TTL.");
                expect(Date.parse(expiresAt) - Date.parse(observedAt)).toBe(fresh ? 120_000 : 60_000);
              }
              expect(events.filter((tag) => tag === "pre-start" || tag === "post-start")).toEqual([
                "pre-start",
                "post-start",
              ]);
            }),
          ),
        );
      });
    }),
  40_000,
);

test
  .skipIf(process.platform === "win32")
  .each([
    "missing",
    "replaced",
    "missing its creation marker after waiting",
    "redirected by .git/commondir while waiting",
  ] as const)(
  "resuming a killed create does not start a checkout that is %s",
  (problem) =>
    withLocalFixture({ services, routes: false }, async (fixture) => {
      const { parent } = fixture;
      await Effect.runPromise(fixture.saveRuntime);
      crash(parent, "create");
      const waiting = Deferred.makeUnsafe<void>();
      await withLocalFixture(
        {
          parent,
          services,
          routes: false,
          onEvent: (event) => {
            if (event._tag === "lock.wait" && event.subject === "app")
              Effect.runSync(Deferred.succeed(waiting, undefined));
          },
        },
        (next) =>
          Effect.runPromise(
            next.provide(
              Effect.gen(function* () {
                const local = yield* openLocalWorkspaces(yield* whereAmI(next.projectRoot));
                const reads = yield* openLocalWorkspaceReads(next.projectRoot);
                const status = yield* reads.status(workspace);
                const root = status.workspace?.directory;
                const requestId = status.pending?.requestId;
                if (root === undefined || requestId === undefined)
                  throw new Error("Expected an interrupted create.");
                const resume = Effect.flip(local.create({ requestId }));
                if (problem === "missing" || problem === "replaced") {
                  yield* Effect.promise(() => rename(root, `${root}-moved`));
                  if (problem === "replaced") yield* Effect.promise(() => mkdir(root));
                  expect(yield* resume).toMatchObject({ _tag: "GitRepositoryError" });
                  expect((yield* reads.status(workspace)).workspace?.reason).toContain(
                    `lando workspace:remove ${workspace}`,
                  );
                } else {
                  const held = yield* Deferred.make<void>();
                  const holder = yield* withAppMutationLock(
                    { kind: "user", id: root, root },
                    Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)),
                  ).pipe(Effect.forkScoped);
                  yield* Deferred.await(held).pipe(Effect.timeout("5 seconds"));
                  const retry = yield* resume.pipe(Effect.forkScoped);
                  yield* Effect.raceFirst(
                    Deferred.await(waiting),
                    Fiber.join(retry).pipe(Effect.andThen(Effect.die(new Error("Retry did not wait.")))),
                  ).pipe(Effect.timeout("5 seconds"));
                  yield* Effect.promise(() =>
                    problem === "missing its creation marker after waiting"
                      ? rm(join(root, ".git", "lando-workspace"))
                      : writeFile(join(root, ".git", "commondir"), "../other\n"),
                  );
                  yield* Fiber.interrupt(holder);
                  expect(yield* Fiber.join(retry)).toMatchObject({
                    _tag: "WorkspaceUncertainError",
                    reason: "outcome-unknown",
                    remediation: expect.stringContaining(`lando workspace:start ${workspace}`),
                  });
                }
                expect((yield* reads.status(workspace)).pending).toMatchObject({
                  requestId,
                  completed: ["checkout"],
                  delivery: "unfinished",
                });
              }).pipe(Effect.scoped),
            ),
          ),
      );
    }),
  30_000,
);
