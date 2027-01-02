import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { StepCommand } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

test("expiry dispatch and recovery address the host without changing the SSH scope or token", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const dispatched: string[] = [];
      const addressed: Array<Pick<StepCommand<"stop">["intent"], "machine" | "scope">> = [];
      const resumed: string[] = [];
      const h = yield* fixture({
        after: ({ entry, intent }) =>
          Effect.gen(function* () {
            if (entry.step !== "stop") return;
            dispatched.push(entry.token);
            addressed.push({ machine: intent.machine, scope: intent.scope });
            return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
          }),
        resolveMaintenanceStop: ({ entry, intent }) =>
          Effect.sync(() => {
            resumed.push(entry.token);
            addressed.push({ machine: intent.machine, scope: intent.scope });
            return { outcome: "complete", completed: { step: "stop" } };
          }),
      });
      const offer = { label: "project", generation: "first" };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 2,
        maxTransferBytes: 32 * 1024 ** 2,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const scope = { installationId: "client-installation", projectId: "clone", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const first = { ...h.create("one"), scope, cpus: 1, ttlMs: 1000 };
      yield* h.run(first, origin);
      yield* TestClock.adjust("1 second");

      expect((yield* h.run({ ...h.create("trigger"), cpus: 1 })).warnings).toEqual(["reconcile-failed"]);
      expect((yield* h.run({ ...h.create("retry"), cpus: 1 })).warnings).toBeUndefined();

      expect(dispatched).toHaveLength(1);
      expect(resumed).toEqual(dispatched);
      expect(addressed).toEqual([
        { machine: h.machine, scope },
        { machine: h.machine, scope },
      ]);
      expect(
        (yield* h.target.status({ origin, scope, workspaceId: first.workspaceId })).workspace,
      ).toMatchObject({
        state: "stopped",
        generation: 1,
        expired: false,
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
