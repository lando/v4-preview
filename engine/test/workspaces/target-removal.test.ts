import { expect, test } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import type { WorkspaceOrigin } from "../../src/workspaces/capabilities.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import type { WorkspaceStep } from "../../src/workspaces/state.ts";
import { commit, fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
type Fixture = Effect.Success<ReturnType<typeof fixture>>;

const prepareStoppedRemoval = (h: Fixture, create = h.create("one"), origin: WorkspaceOrigin = h.origin) =>
  Effect.gen(function* () {
    yield* h.run(create, origin);
    const base = {
      scope: create.scope,
      machine: create.machine,
      workspaceId: create.workspaceId,
      name: create.name,
    };
    yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 }, origin);
    return { ...base, method: "remove", requestId: "remove-one", generation: 2 } satisfies WorkspaceIntent;
  });

const offeredSource = (h: Fixture) =>
  Effect.gen(function* () {
    const offer = { label: "test-offer", generation: "first" };
    yield* h.target.publishOffer({
      ...offer,
      repository: h.repository,
      maxWorkspaces: 2,
      maxTransferBytes: 32 * 1024 ** 2,
      requireWorkspaceTrust: false,
      allow: [],
    });
    const scope = { installationId: "client-1", projectId: "clone-1", offer };
    return {
      offer,
      create: { ...h.create("one"), scope },
      origin: { origin: "ssh", installationId: scope.installationId } as const,
    };
  });

test("reports HEAD after a dirty removal refusal without changing locks or target state", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        guards: () =>
          Effect.fail(
            new WorkspaceRemoveRefusedError({
              reason: "dirty",
              message: "Secret owner diagnostic",
              remediation: "Preserve the changes.",
            }),
          ),
      });
      const remove = yield* prepareStoppedRemoval(h);
      const refusal = yield* Effect.result(h.run(remove));
      expect(refusal).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceRemoveRefusedError",
          reason: "dirty",
          context: { receipt: { delivery: "settled", workspace: { generation: 2, state: "stopped" } } },
        },
      });
      const locks = join(h.root, "operation-locks");
      const file = join(h.root, "workspaces", "target.json");
      const snapshot = Effect.promise(async () => {
        const capture = async (path: string) => {
          const { ino, mtimeMs, ctimeMs } = await stat(path);
          return { ino, mtimeMs, ctimeMs, contents: await readFile(path, "utf8") };
        };
        const names = (await readdir(locks)).sort();
        return {
          target: await capture(file),
          sentinels: await Promise.all(names.map(async (name) => [name, await capture(join(locks, name))])),
        };
      });
      const before = yield* snapshot;
      const status = yield* h.target.status({
        origin: h.origin,
        scope: remove.scope,
        workspaceId: remove.workspaceId,
        requestId: remove.requestId,
      });
      expect(status).toMatchObject({
        workspace: { generation: 2, state: "stopped", headCommit: commit },
        pending: { requestId: remove.requestId, delivery: "settled" },
      });
      expect(yield* snapshot).toEqual(before);
      expect(yield* Effect.result(h.run(remove))).toEqual(refusal);
      expect([...h.deleted]).toEqual([]);
      expect([...h.checkouts]).toEqual(["one"]);
      expect(yield* Effect.promise(() => readFile(file, "utf8"))).not.toContain("Secret owner diagnostic");
    }),
  ));

test("retains completing removal after revoked offer retirement and never replays an older create", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const { offer, create, origin } = yield* offeredSource(h);
      yield* h.run(create, origin);
      yield* h.target.revokeOffer(offer.label);
      const base = { scope: create.scope, machine: h.machine, workspaceId: "one", name: "one" };
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 }, origin);
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      const finished = yield* h.run(remove, origin);
      expect(yield* h.run(remove, origin)).toEqual(finished);
      expect(yield* Effect.result(h.run(create, origin))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "removed" },
      });
      expect(
        yield* Effect.result(h.run({ ...remove, preservedCommit: create.commit }, origin)),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "intent-changed" } });
      expect([...h.checkouts]).toEqual([]);
    }),
  ));

test("resuming the same SSH remove after destroy loses its acknowledgment prunes without destroying again", () =>
  check(
    Effect.gen(function* () {
      const deletion: WorkspaceStep[] = [];
      const h = yield* fixture({
        after: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step === "destroy") {
              deletion.push(entry.step);
              return yield* new StateStoreError({
                reason: "io",
                operation: "mutate",
                remediation: "Retry later.",
              });
            }
            if (entry.step === "prune") deletion.push(entry.step);
          }),
      });
      const { create, origin } = yield* offeredSource(h);
      const remove = yield* prepareStoppedRemoval(h, create, origin);
      expect(yield* Effect.result(h.run(remove, origin))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      expect([...h.deleted]).toEqual(["one"]);
      expect([...h.checkouts]).toEqual(["one"]);
      const interrupted = yield* h.target.status({
        origin,
        scope: remove.scope,
        workspaceId: remove.workspaceId,
        requestId: remove.requestId,
      });
      expect(interrupted).toMatchObject({
        workspace: { generation: 3, state: "partial" },
        pending: { delivery: "unfinished", completed: [] },
      });

      const finished = yield* h.run(remove, origin);
      expect(finished).toMatchObject({
        delivery: "settled",
        completed: ["destroy", "prune"],
      });
      expect(deletion).toEqual(["destroy", "prune"]);
      expect([...h.checkouts]).toEqual([]);
      expect(yield* h.run(remove, origin)).toEqual(finished);
    }),
  ));

test.each([
  { step: "destroy", delivery: "settled", state: "stopped", completed: [], removed: [] },
  { step: "prune", delivery: "unfinished", state: "partial", completed: ["destroy"], removed: ["one"] },
] as const)(
  "changed during $step preserves the checkout and settles $state",
  ({ step, delivery, state, completed, removed }) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          before: ({ entry }) =>
            entry.step === step
              ? Effect.fail(
                  new WorkspaceRemoveRefusedError({
                    reason: "changed",
                    message: "The inspection no longer matches the checkout.",
                    remediation: "Inspect the checkout again before removing it.",
                  }),
                )
              : Effect.void,
        });
        const remove = yield* prepareStoppedRemoval(h);
        expect(yield* Effect.result(h.run(remove))).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "WorkspaceRemoveRefusedError",
            reason: "changed",
            context: { receipt: { delivery, completed, workspace: { state, generation: 3 } } },
          },
        });
        const status = yield* h.target.status({
          origin: h.origin,
          scope: remove.scope,
          workspaceId: remove.workspaceId,
          requestId: remove.requestId,
        });
        expect(status).toMatchObject({
          workspace: { state, generation: 3 },
          pending: { delivery, completed },
        });
        expect([...h.deleted]).toEqual([...removed]);
        expect([...h.checkouts]).toEqual(["one"]);
      }),
    ),
);

test("a refusal names what to act on without repeating the owner's message", () =>
  check(
    Effect.gen(function* () {
      const items = ["refs/stash", "refs/heads/idea"];
      const h = yield* fixture({
        guards: () =>
          Effect.fail(
            new WorkspaceRemoveRefusedError({
              reason: "unmerged",
              message: "Commits in /private/host/checkout exist nowhere else.",
              remediation: "Open /private/host/checkout.",
              items,
            }),
          ),
      });
      const failure = yield* Effect.flip(h.run(yield* prepareStoppedRemoval(h)));

      expect(failure).toMatchObject({
        _tag: "WorkspaceRemoveRefusedError",
        reason: "unmerged",
        items,
        context: { receipt: { delivery: "settled", workspace: { state: "stopped" } } },
      });
      expect(JSON.stringify(failure)).not.toContain("/private/host");
    }),
  ));

test.each([
  ["replaced", "Move that folder away on the host"],
  ["recreated", "Run `lando destroy` in the workspace folder on the host"],
  ["unmerged", "Preserve the workspace commits in another ref on the host"],
  ["ignored", "Preserve them outside the workspace folder"],
] as const)("an unfinished removal refused as %s says what to do before resuming it", (reason, action) =>
  check(
    Effect.gen(function* () {
      const items = ["vendor/one"];
      const refusal = new WorkspaceRemoveRefusedError({
        reason,
        message: "The removal can't continue.",
        remediation: "Open /private/host/checkout.",
        items,
      });
      const h = yield* fixture({
        guards: ({ checkpoint }) =>
          checkpoint?.completed.includes("destroy")
            ? Effect.fail(refusal)
            : Effect.succeed({ _tag: "Inspected", inspectionDigest: "a".repeat(64) }),
        before: ({ entry }) => (entry.step === "prune" ? Effect.fail(changed()) : Effect.void),
      });
      const remove = yield* prepareStoppedRemoval(h);
      yield* Effect.flip(h.run(remove));
      const failure = yield* Effect.flip(h.run(remove));

      expect(failure).toMatchObject({
        _tag: "WorkspaceRemoveRefusedError",
        reason,
        items,
        context: { receipt: { delivery: "unfinished", completed: ["destroy"] } },
      });
      expect(failure).toMatchObject({ remediation: expect.stringContaining(action) });
      expect(failure).toMatchObject({ remediation: expect.stringContaining("original removal request") });
      expect(failure).toMatchObject({ remediation: expect.not.stringContaining("/private/host") });
    }),
  ),
);

test("a destroy that refuses a changed workspace still names what changed", () =>
  check(
    Effect.gen(function* () {
      const items = ["src/index.ts"];
      const h = yield* fixture({
        before: ({ entry }) =>
          entry.step === "destroy"
            ? Effect.fail(
                new WorkspaceRemoveRefusedError({
                  reason: "changed",
                  message: "Changed in /private/host/checkout.",
                  remediation: "Open /private/host/checkout.",
                  items,
                }),
              )
            : Effect.void,
      });
      const failure = yield* Effect.flip(h.run(yield* prepareStoppedRemoval(h)));

      expect(failure).toMatchObject({
        _tag: "WorkspaceRemoveRefusedError",
        reason: "changed",
        items,
        context: { receipt: { delivery: "settled", workspace: { state: "stopped" } } },
      });
      expect(JSON.stringify(failure)).not.toContain("/private/host");
    }),
  ));

test("each removal attempt deletes only the ignored entries confirmed for it", () =>
  check(
    Effect.gen(function* () {
      let crash = true;
      const seen: [string, readonly string[] | undefined][] = [];
      const h = yield* fixture({
        guards: ({ confirmedIgnored }) =>
          Effect.sync(() => {
            seen.push(["guard", confirmedIgnored]);
            return { _tag: "Inspected", inspectionDigest: "a".repeat(64) };
          }),
        before: ({ entry, intent, confirmedIgnored }) => {
          if (intent.method !== "remove") return Effect.void;
          seen.push([entry.step, confirmedIgnored]);
          if (entry.step !== "prune" || !crash) return Effect.void;
          crash = false;
          return Effect.fail(changed());
        },
      });
      const remove = yield* prepareStoppedRemoval(h);
      const attempt = (confirmedIgnored: readonly string[]) =>
        h.target.mutate({
          origin: h.origin,
          intent: remove,
          digest: intentDigest(remove),
          confirmedIgnored,
        });
      yield* Effect.flip(attempt([".env"]));
      yield* attempt([".env", "vendor/two/"]);

      expect(seen).toEqual([
        ["guard", [".env"]],
        ["destroy", [".env"]],
        ["prune", [".env"]],
        ["guard", [".env", "vendor/two/"]],
        ["prune", [".env", "vendor/two/"]],
      ]);
    }),
  ));

const changed = () =>
  new WorkspaceRemoveRefusedError({
    reason: "changed",
    message: "The inspection no longer matches the checkout.",
    remediation: "Inspect the checkout again before removing it.",
  });

test.each(["destroy", "prune"] as const)("a %s that stopped halfway finishes on the next attempt", (step) =>
  check(
    Effect.gen(function* () {
      let attempts = 0;
      const h = yield* fixture({
        before: ({ entry }) => {
          if (entry.step !== step) return Effect.void;
          attempts += 1;
          return attempts === 1 ? Effect.fail(changed()) : Effect.void;
        },
        evidence: ({ entry }) =>
          entry.step === step ? Effect.succeed({ outcome: "incomplete", step }) : undefined,
      });
      const remove = yield* prepareStoppedRemoval(h);
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "changed",
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        },
      });

      expect(yield* h.run(remove)).toMatchObject({ delivery: "settled", completed: ["destroy", "prune"] });
      expect(attempts).toBe(2);
      expect([...h.checkouts]).toEqual([]);
    }),
  ),
);

test("a destroy whose incomplete evidence names prune stays uncertain without repeating destroy", () =>
  check(
    Effect.gen(function* () {
      let attempts = 0;
      const h = yield* fixture({
        before: ({ entry }) => {
          if (entry.step !== "destroy") return Effect.void;
          attempts += 1;
          return attempts === 1 ? Effect.fail(changed()) : Effect.void;
        },
        evidence: ({ entry }) =>
          entry.step === "destroy"
            ? Effect.succeed({ outcome: "incomplete", step: "prune" as const })
            : undefined,
      });
      const remove = yield* prepareStoppedRemoval(h);
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "changed",
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        },
      });

      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
      });
      expect(attempts).toBe(1);
      expect([...h.deleted]).toEqual([]);
    }),
  ));

test("changed after dispatch cannot settle a remove when deletion evidence is unknown", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        uncertainEvidenceFor: "destroy",
        after: ({ entry }) => (entry.step === "destroy" ? Effect.fail(changed()) : Effect.void),
      });
      const remove = yield* prepareStoppedRemoval(h);
      const result = yield* Effect.result(h.run(remove));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "changed", context: { receipt: { delivery: "unfinished" } } },
      });
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
      });
      expect([...h.deleted]).toEqual(["one"]);
      expect([...h.checkouts]).toEqual(["one"]);
    }),
  ));

test("a consent list from SSH is refused, recorded, replayed, and guards or deletes nothing", () =>
  check(
    Effect.gen(function* () {
      let guarded = 0;
      let performed = 0;
      const h = yield* fixture({
        guards: () =>
          Effect.sync(() => {
            guarded += 1;
            return { _tag: "Inspected", inspectionDigest: "b".repeat(64) } as const;
          }),
        before: ({ entry }) => {
          if (entry.step === "destroy" || entry.step === "prune") performed += 1;
          return Effect.void;
        },
      });
      const { create, origin } = yield* offeredSource(h);
      yield* h.run(create, origin);
      const base = {
        scope: create.scope,
        machine: create.machine,
        workspaceId: create.workspaceId,
        name: create.name,
      };
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 }, origin);
      guarded = 0;
      performed = 0;
      const remove = {
        ...base,
        method: "remove",
        requestId: "remove-ignored",
        generation: 2,
      } as const;
      const attempt = h.target.mutate({
        origin,
        intent: remove,
        digest: intentDigest(remove),
        confirmedIgnored: [".env"],
      });

      const live = yield* Effect.flip(attempt);
      expect(live).toMatchObject({
        _tag: "WorkspaceRemoveRefusedError",
        reason: "not-host",
        context: {
          receipt: {
            requestId: remove.requestId,
            method: "remove",
            delivery: "settled",
            next: [],
          },
        },
      });
      const status = yield* h.target.status({
        origin,
        scope: create.scope,
        workspaceId: create.workspaceId,
        requestId: remove.requestId,
        method: "remove",
      });
      expect(status.pending).toMatchObject({
        requestId: remove.requestId,
        method: "remove",
        delivery: "settled",
        outcome: "not-host",
      });
      expect(yield* Effect.flip(attempt)).toEqual(live);
      expect(guarded).toBe(0);
      expect(performed).toBe(0);
      expect([...h.deleted]).toEqual([]);
      expect([...h.checkouts]).toEqual([create.workspaceId]);
    }),
  ));
