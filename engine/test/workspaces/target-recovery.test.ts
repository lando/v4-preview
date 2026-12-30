import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { sha256Hex } from "@lando/sdk/digest";
import {
  StateStoreError,
  WorkspaceNotStartedError,
  WorkspaceSourceError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import type { BundleReceiver } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import type { WorkspaceStep } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;
const crash = () =>
  new StateStoreError({
    reason: "io",
    operation: "mutate",
    remediation: "Resume from the recorded request.",
  });
const run = <E>(effect: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

test("a crashed SSH create restages before reacquiring capacity and does not spend a second offer slot", () =>
  run(
    Effect.gen(function* () {
      const oid = "b".repeat(40);
      let crashBeforeCheckout = true;
      const completed: WorkspaceStep[] = [];
      const h = yield* fixture({
        missingCommit: oid,
        before: ({ entry }) =>
          entry.step === "checkout" && crashBeforeCheckout ? Effect.fail(crash()) : Effect.void,
        after: ({ entry }) =>
          Effect.sync(() => {
            completed.push(entry.step);
          }),
      });
      const offer = { label: "builder", generation: "first" };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 1,
        maxTransferBytes: 1024,
        requireWorkspaceTrust: false,
        allow: [],
      });
      yield* h.target.setBudget({ cpus: 2, memoryBytes: GiB });
      const origin = { origin: "ssh", installationId: "ssh-client" } as const;
      const scope = { installationId: origin.installationId, projectId: "project", offer };
      const intent = {
        ...h.create("remote"),
        scope,
        commit: oid,
        noTransfer: false,
        cpus: 2,
        memoryBytes: GiB,
      };
      const selection = { origin, scope, workspaceId: intent.workspaceId, requestId: intent.requestId };
      const stages: string[] = [];
      const payload = "simulated scoped bundle";
      const receive: BundleReceiver = ({ stage }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeFile(stage, payload));
          stages.push(stage);
          return { bytes: payload.length, sha256: sha256Hex(payload) };
        });
      const dispatch = h.target.mutate({ origin, intent, digest: intentDigest(intent), receive });

      expect(yield* Effect.result(dispatch)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError" },
      });
      expect((yield* h.target.status(selection)).workspace).toMatchObject({
        state: "creating",
        generation: 1,
      });
      expect(completed).toEqual([]);
      crashBeforeCheckout = false;
      yield* h.target.setBudget({ cpus: 1, memoryBytes: GiB });
      expect(yield* Effect.result(dispatch)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "over-budget", context: { receipt: { delivery: "unfinished", completed: [] } } },
      });
      const checkpoint = yield* h.target.status(selection);
      expect(checkpoint).toMatchObject({
        workspace: { state: "partial", generation: 1 },
        pending: { requestId: intent.requestId, delivery: "unfinished", completed: [] },
      });
      expect(checkpoint.workspace?.claim).toBeUndefined();
      expect(stages).toHaveLength(2);
      expect(completed).toEqual([]);

      yield* h.target.setBudget({ cpus: 2, memoryBytes: GiB });
      expect(yield* dispatch).toMatchObject({
        delivery: "settled",
        workspace: { generation: 1, state: "running" },
      });
      expect(new Set(stages).size).toBe(3);
      expect(completed).toEqual(["checkout", "activate"]);
    }),
  ));

test.each(["complete", "unknown"] as const)(
  "a pending checkout with %s token evidence does not request a second upload even when objects appear missing",
  (evidence) =>
    run(
      Effect.gen(function* () {
        const h = yield* fixture({
          probeSource: () => Effect.succeed({ objects: "missing", have: [] }),
          ...(evidence === "unknown" ? { uncertainEvidenceFor: "checkout" } : {}),
          after: ({ entry }) => (entry.step === "checkout" ? Effect.fail(crash()) : Effect.void),
        });
        const intent = { ...h.create("one"), noTransfer: false };
        let transfers = 0;
        const dispatch = h.target.mutate({
          origin: h.origin,
          intent,
          digest: intentDigest(intent),
          receive: () =>
            Effect.sync(() => {
              transfers += 1;
              return { bytes: 1, sha256: sha256Hex("a") };
            }),
        });
        expect(yield* Effect.result(dispatch)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "io" },
        });

        const resumed = yield* Effect.result(dispatch);

        expect(transfers).toBe(1);
        expect(resumed).toMatchObject(
          evidence === "complete"
            ? { _tag: "Success", success: { completed: ["checkout", "activate"] } }
            : {
                _tag: "Failure",
                failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
              },
        );
        expect([...h.checkouts]).toEqual(["one"]);
      }),
    ),
);

test("a create checks out the uploaded commits and never asks for them again", () =>
  run(
    Effect.gen(function* () {
      const uploads: string[] = [];
      const received: (string | undefined)[] = [];
      let crashed = false;
      const h = yield* fixture({
        probeSource: () => Effect.succeed({ objects: "missing", have: [] }),
        after: ({ entry, quarantine }) => {
          if (entry.step === "checkout") received.push(quarantine?.path);
          if (entry.step === "checkout") expect(entry.token).toBe("one");
          if (entry.step !== "activate" || crashed) return Effect.void;
          crashed = true;
          return Effect.fail(crash());
        },
      });
      const intent = { ...h.create("one"), noTransfer: false };
      const dispatch = h.target.mutate({
        origin: h.origin,
        intent,
        digest: intentDigest(intent),
        receive: ({ stage }) =>
          Effect.sync(() => {
            uploads.push(stage);
            return { bytes: 1, sha256: sha256Hex("a") };
          }),
      });
      expect(yield* Effect.result(dispatch)).toMatchObject({ _tag: "Failure" });

      expect(yield* dispatch).toMatchObject({ completed: ["checkout", "activate"] });

      expect(uploads).toHaveLength(1);
      expect(received).toEqual(uploads);
    }),
  ));

test.each([
  { reason: "base-missing", have: ["c".repeat(40)], retried: true },
  { reason: "base-missing", have: [], retried: false },
  { reason: "invalid-bundle", have: ["c".repeat(40)], retried: false },
] as const)(
  "a create asks once more for everything when the bundle lacks its base ($reason, have: $have)",
  ({ reason, have, retried }) =>
    run(
      Effect.gen(function* () {
        const asked: { readonly have: readonly string[]; readonly stage: string }[] = [];
        const h = yield* fixture({
          probeSource: () => Effect.succeed({ objects: "missing", have }),
          quarantine: ({ transfer }) =>
            transfer.have.length > 0 || !retried
              ? Effect.fail(
                  new WorkspaceSourceError({
                    reason,
                    message: "The bundle needs a commit this repository does not hold.",
                    remediation: "Send the whole history.",
                  }),
                )
              : Effect.succeed({ path: transfer.stage }),
        });
        const intent = { ...h.create("one"), noTransfer: false };
        const result = yield* Effect.result(
          h.target.mutate({
            origin: h.origin,
            intent,
            digest: intentDigest(intent),
            receive: (request) =>
              Effect.sync(() => {
                asked.push(request);
                return { bytes: 1, sha256: sha256Hex("a") };
              }),
          }),
        );

        expect(result).toMatchObject(
          retried
            ? { _tag: "Success", success: { completed: ["checkout", "activate"] } }
            : { _tag: "Failure", failure: { _tag: "WorkspaceSourceError", reason } },
        );
        expect(asked.map((request) => request.have)).toEqual(retried ? [have, []] : [have]);
        expect(new Set(asked.map(({ stage }) => stage)).size).toBe(asked.length);
      }),
    ),
);

test("a fresh start finishes a claim-holding partial workspace and fences the old request", () =>
  run(
    Effect.gen(function* () {
      const activated: string[] = [];
      let activationFails = true;
      const h = yield* fixture({
        uncertainEvidenceFor: "activate",
        after: ({ entry, workspace }) =>
          entry.step === "activate"
            ? Effect.sync(() => {
                activated.push(workspace.id);
              }).pipe(Effect.andThen(activationFails ? Effect.fail(crash()) : Effect.void))
            : Effect.void,
      });
      const intent = h.create("one");
      const selection = { origin: h.origin, scope: h.scope, workspaceId: intent.workspaceId };
      expect(yield* Effect.result(h.run(intent))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError" },
      });

      const retry = yield* Effect.result(h.run(intent));
      expect(retry).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceUncertainError",
          reason: "outcome-unknown",
          context: { receipt: { delivery: "unfinished", completed: ["checkout"] } },
        },
      });
      if (retry._tag === "Failure") {
        expect(retry.failure.remediation).toContain("lando workspace:start one");
        expect(retry.failure.remediation).not.toContain("workspace:status");
      }
      const status = yield* h.target.status({ ...selection, requestId: intent.requestId });
      expect(status.workspace).toMatchObject({ state: "partial", generation: 1, claim: { cpus: 2 } });
      expect(status.next).toMatchObject([
        { kind: "supersede", id: "apps:workspace:start", reason: "finish-partial" },
        { kind: "supersede", id: "apps:workspace:stop", reason: "release-held-claim" },
        { kind: "inspect", id: "apps:workspace:status" },
        { kind: "resume", id: "apps:workspace:create", flags: { request: intent.requestId } },
      ]);

      let fetched = false;
      const beforeStart = yield* Effect.result(
        h.target.withUse({ ...selection, kind: "fetch" }, () =>
          Effect.sync(() => {
            fetched = true;
          }),
        ),
      );
      expect(beforeStart).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-state" } });
      if (beforeStart._tag === "Failure")
        expect(beforeStart.failure.remediation).toContain("workspace:start");
      expect(fetched).toBe(false);

      activationFails = false;
      const started = yield* h.run({
        scope: intent.scope,
        workspaceId: intent.workspaceId,
        machine: intent.machine,
        name: intent.name,
        method: "start",
        requestId: "fresh-start",
        generation: 1,
      });
      expect(started).toMatchObject({
        delivery: "settled",
        completed: ["activate"],
        workspace: { state: "running", generation: 2, claim: { cpus: 2 } },
      });
      expect(activated).toEqual(["one", "one"]);

      expect(yield* Effect.result(h.run(intent))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkspaceRequestError", reason: "stale" },
      });
      expect(
        yield* Effect.result(
          h.target.withUse({ ...selection, kind: "fetch" }, () =>
            Effect.sync(() => {
              fetched = true;
            }),
          ),
        ),
      ).toMatchObject({ _tag: "Success" });
      expect(fetched).toBe(true);
    }),
  ));

test("a fresh start supersedes an uncertain stop checkpoint", () =>
  run(
    Effect.gen(function* () {
      let stopFails = true;
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "stop" && stopFails
            ? Effect.fail(
                new WorkspaceUncertainError({
                  reason: "outcome-unknown",
                  message: "Stop acknowledgement was lost.",
                  remediation: "Inspect the workspace.",
                }),
              )
            : Effect.void,
      });
      const create = h.create("one");
      yield* h.run(create);
      const { workspaceId, name, scope, machine } = create;
      const base = { workspaceId, name, scope, machine };
      const stop = { ...base, method: "stop", requestId: "stop-one", generation: 1 } as const;
      expect(yield* Effect.result(h.run(stop))).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceUncertainError",
          context: { receipt: { delivery: "unfinished", workspace: { state: "partial" } } },
        },
      });
      expect(yield* h.target.status({ ...base, origin: h.origin })).toMatchObject({
        workspace: { state: "partial", generation: 2 },
      });

      stopFails = false;
      const started = yield* h.run({
        ...base,
        method: "start",
        requestId: "start-one",
        generation: 2,
      });

      expect(started).toMatchObject({
        delivery: "settled",
        completed: ["activate"],
        workspace: { state: "running", generation: 3 },
      });
      expect(yield* Effect.result(h.run(stop))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkspaceRequestError", reason: "stale" },
      });
    }),
  ));

test("a fresh start answers busy while the earlier owner holds the workspace lock", () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture({
        before: ({ entry }) =>
          entry.step === "activate"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      const create = h.create("one");
      const owner = yield* Effect.forkScoped(Effect.result(h.run(create)));
      yield* Deferred.await(entered);
      const start = {
        workspaceId: create.workspaceId,
        name: create.name,
        scope: create.scope,
        machine: create.machine,
        method: "start",
        requestId: "fresh-start",
        generation: 1,
      } as const;

      const refused = yield* Effect.flip(h.run(start));

      expect(refused).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "busy" });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(owner)).toMatchObject({
        _tag: "Success",
        success: { workspace: { state: "running", generation: 1 } },
      });
    }),
  ));

test("a fresh start of a claim-holding partial workspace asks for no new claim", () =>
  run(
    Effect.gen(function* () {
      const h = yield* fixture({
        after: ({ entry, intent }) =>
          entry.step === "activate" && intent.method === "create"
            ? Effect.fail(
                new WorkspaceNotStartedError({
                  reason: "start-failed",
                  message: "Activation failed.",
                  remediation: "Inspect startup diagnostics.",
                }),
              )
            : Effect.void,
      });
      yield* h.target.setBudget({ cpus: 2, memoryBytes: 4 * GiB });
      const create = { ...h.create("one"), cpus: 2, memoryBytes: 4 * GiB };
      expect(yield* Effect.flip(h.run(create))).toMatchObject({ _tag: "WorkspaceNotStartedError" });
      yield* h.target.setBudget({ cpus: 1, memoryBytes: 1 * GiB });

      const started = yield* h.run({
        scope: create.scope,
        workspaceId: create.workspaceId,
        name: create.name,
        machine: create.machine,
        method: "start",
        requestId: "finish-one",
        generation: 1,
      });

      expect(started).toMatchObject({
        delivery: "settled",
        completed: ["activate"],
        workspace: { state: "running", generation: 2, claim: { cpus: 2, memoryBytes: 4 * GiB } },
        warnings: ["overcommitted"],
      });
    }),
  ));

test("a fresh start reacquires a released claim at its stored size without counting its own row", () =>
  run(
    Effect.gen(function* () {
      let activationFails = true;
      const h = yield* fixture({
        after: ({ entry, workspace }) =>
          entry.step === "activate" && workspace.id === "one" && activationFails
            ? Effect.fail(
                new WorkspaceNotStartedError({
                  reason: "start-failed",
                  message: "Activation failed.",
                  remediation: "Inspect startup diagnostics.",
                }),
              )
            : Effect.void,
      });
      yield* h.target.setBudget({ cpus: 2, memoryBytes: 4 * GiB });
      const create = { ...h.create("one"), cpus: 2, memoryBytes: 4 * GiB };
      expect(yield* Effect.flip(h.run(create))).toMatchObject({ _tag: "WorkspaceNotStartedError" });
      h.running.delete(create.workspaceId);
      const sibling = { ...h.create("sibling"), cpus: 2, memoryBytes: 4 * GiB };
      yield* h.run(sibling);
      const released = yield* h.target.status({
        origin: h.origin,
        scope: h.scope,
        workspaceId: create.workspaceId,
      });
      expect(released.workspace).toMatchObject({ state: "partial" });
      expect(released.workspace?.claim).toBeUndefined();
      yield* h.run({
        scope: sibling.scope,
        workspaceId: sibling.workspaceId,
        name: sibling.name,
        machine: sibling.machine,
        method: "stop",
        requestId: "stop-sibling",
        generation: 1,
      });

      activationFails = false;
      const started = yield* h.run({
        scope: create.scope,
        workspaceId: create.workspaceId,
        name: create.name,
        machine: create.machine,
        method: "start",
        requestId: "finish-one",
        generation: 1,
      });

      expect(started).toMatchObject({
        delivery: "settled",
        completed: ["activate"],
        workspace: { state: "running", generation: 2, claim: { cpus: 2, memoryBytes: 4 * GiB } },
      });
    }),
  ));

test("out-of-band running adopts the stored claim and out-of-band stop releases it", () =>
  run(
    Effect.gen(function* () {
      const h = yield* fixture();
      const intent = { ...h.create("one"), cpus: 2, memoryBytes: GiB };
      const selection = { origin: h.origin, scope: h.scope, workspaceId: intent.workspaceId };
      const operation = {
        workspaceId: intent.workspaceId,
        name: intent.name,
        scope: intent.scope,
        machine: intent.machine,
      };
      yield* h.run(intent);
      yield* h.run({ ...operation, method: "stop", requestId: "stop-one", generation: 1 });
      yield* h.target.setBudget({ cpus: 1, memoryBytes: GiB });

      h.running.add(intent.workspaceId);
      const refreshed = yield* h.run({
        ...operation,
        method: "start",
        requestId: "refresh-one",
        generation: 2,
      });
      expect(refreshed).toMatchObject({
        warnings: ["overcommitted"],
        workspace: { state: "running", claim: { cpus: 2, memoryBytes: GiB } },
      });
      const create = { ...h.create("other"), cpus: 1, memoryBytes: GiB };
      expect(yield* Effect.result(h.run(create))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "over-budget" },
      });

      h.running.delete(intent.workspaceId);
      expect(yield* h.run({ ...create, requestId: "create-after-release" })).toMatchObject({
        workspace: { state: "running", claim: { cpus: 1, memoryBytes: GiB } },
      });
      const stopped = yield* h.target.status(selection);
      expect(stopped.workspace).toMatchObject({ state: "stopped" });
      expect(stopped.workspace?.claim).toBeUndefined();
    }),
  ));
