import { expect, test } from "bun:test";
import { exists } from "node:fs/promises";
import { ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import {
  HostHeadroom,
  localWorkspaceBudget,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
  whereAmI,
} from "../../src/workspaces/local.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";
import { claim, removalContext, workspace } from "./removal-fixture.ts";

const services =
  "  db:\n    type: lando\n    image: alpine:3\n    home: false\n    build:\n      app: ['true']\n" +
  "  web:\n    from: db\n    command: sleep infinity\n";

test.each([
  ["resume", "before"],
  ["resume", "after"],
  ["stop", "before"],
  ["remove", "before"],
] as const)(
  "can %s after an interrupted create paused %s the dependent service starts",
  (action, boundary) => {
    const reached = Deferred.makeUnsafe<void>();
    let pause = true;
    const headroom = HostHeadroom.layerWith(
      Effect.succeed({
        detectedCpus: 8,
        detectedMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
      }),
    );
    return withLocalFixture(
      {
        services,
        routes: false,
        onApply: (phase, plan) =>
          phase === boundary && pause && Object.keys(plan.services).includes("web")
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      },
      (fixture) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
            yield* localWorkspaceBudget(claim);
            const reads = yield* openLocalWorkspaceReads(fixture.projectRoot);
            const first = yield* local.create({ name: workspace, ...claim }).pipe(Effect.forkScoped);
            yield* Effect.raceFirst(
              Deferred.await(reached),
              Fiber.join(first).pipe(Effect.andThen(Effect.die(new Error("Creation did not pause.")))),
            ).pipe(Effect.timeout("10 seconds"));
            const { pending } = yield* reads.status(workspace);
            if (pending === undefined) throw new Error("Expected the active create request.");
            const busy = yield* Effect.flip(local.start({ workspace }));
            expect(busy).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "busy" });
            yield* Fiber.interrupt(first);
            pause = false;

            const { requestId } = pending;
            const { workspace: row } = yield* reads.status(workspace, requestId);
            const folder = row?.directory;
            if (folder === undefined) throw new Error("Expected an interrupted activation with a checkout.");
            expect(row).toMatchObject({ state: "partial", claim });
            const provider = yield* RuntimeProviderRegistry.use((registry) =>
              registry.select(ProviderId.make("test")),
            );
            const current = (yield* provider.list({})).filter(({ status }) => status === "running");
            expect(current.map(({ service }) => String(service)).sort()).toEqual(
              boundary === "before" ? ["db"] : ["db", "web"],
            );

            switch (action) {
              case "resume": {
                const { receipt } = yield* local.create({ requestId });
                expect(receipt.workspace).toMatchObject({ state: "running", claim });
                const running = (yield* provider.list({})).filter(({ status }) => status === "running");
                expect(running.map(({ service }) => String(service)).sort()).toEqual(["db", "web"]);
                for (const { service, containerId } of current) {
                  expect(containerId).toBeString();
                  expect(running.find((item) => item.service === service)?.containerId).toBe(containerId);
                }
                expect(yield* localWorkspaceBudget()).toMatchObject({ claimed: claim, overcommitted: false });
                return;
              }
              case "stop": {
                const { receipt } = yield* local.stop({ workspace });
                expect(receipt.workspace?.state).toBe("stopped");
                expect(receipt.workspace?.claim).toBeUndefined();
                expect(yield* provider.list({})).toMatchObject([{ service: "db", status: "exited" }]);
                expect(yield* Effect.promise(() => exists(folder))).toBe(true);
                return;
              }
              case "remove": {
                const { result } = yield* removalContext(fixture, folder).remove();
                expect(result.receipt?.delivery).toBe("settled");
                expect(yield* provider.list({})).toEqual([]);
                expect(yield* Effect.promise(() => exists(folder))).toBe(false);
                return;
              }
              default:
                return action satisfies never;
            }
          }).pipe(Effect.scoped, Effect.provide(headroom), fixture.provide),
        ),
    );
  },
  30_000,
);
