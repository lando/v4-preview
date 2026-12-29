import { describe, expect, test } from "bun:test";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import {
  type ApprovalGrant,
  type DecideProjectApproval,
  requireProjectApprovals,
  withProjectApprovalTransaction,
} from "../../src/project-approval/authorize.ts";
import { CurrentScratchApproval } from "../../src/project-approval/scratch-approval.ts";
import {
  PendingProjectApprovals,
  coveredContentDigest,
  exposureDigest,
  makeHostApprovalStore,
} from "../../src/project-approval/store.ts";

type Grant = Pick<ApprovalGrant, "scope" | "digests">;

test("covered content identity includes its domain and selected dependency content", () => {
  const input = { layer: "root", dependencies: [["config.ts", "first"]] };
  const digest = coveredContentDigest("typescript", input);
  expect(coveredContentDigest("typescript", { dependencies: input.dependencies, layer: "root" })).toBe(
    digest,
  );
  expect(coveredContentDigest("runtime", input)).not.toBe(digest);
  expect(coveredContentDigest("typescript", { ...input, dependencies: [["config.ts", "second"]] })).not.toBe(
    digest,
  );
});

const digest = (text: string) => coveredContentDigest("runtime", text);
const verified = Effect.void;

test("approvals belong to one project, scope and digest, and revoke leaves other projects alone", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const first: Grant = { scope: "runtime", digests: [digest("first")] };
      const updated: Grant = { scope: "runtime", digests: [digest("updated")] };
      const source: Grant = { scope: "typescript", digests: [digest("first")] };
      const wanted = [first, updated, source];
      expect(yield* store.missing("/first", wanted)).toEqual(wanted);
      yield* store.approve("/first", [first], verified);
      expect(yield* store.missing("/first", wanted)).toEqual([updated, source]);
      expect(yield* store.missing("/other", [first])).toEqual([first]);
      yield* store.approve("/other", [first], verified);
      // Going back to content that was approved before needs no new approval.
      yield* store.approve("/first", [updated, source], verified);
      expect(yield* store.missing("/first", wanted)).toEqual([]);
      yield* store.revoke("/first");
      expect(yield* store.missing("/first", wanted)).toEqual(wanted);
      expect(yield* store.missing("/other", [first])).toEqual([]);
    }),
  );
});

const grantOf = (scope: string, content = scope): ApprovalGrant => ({
  scope,
  digests: [digest(content)],
  items: [{ kind: "bind-mount", file: "/app/.lando.yml", path: [], describe: () => [""] }],
});

test("a project keeps its newest approvals, and other projects keep theirs", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const grants = Array.from({ length: 1010 }, (_, at) => ({
        scope: `at:${at}`,
        digests: [digest("same")] as const,
      }));
      yield* store.approve("/other", grants.slice(0, 1), verified);
      yield* store.approve("/app", grants.slice(0, 10), verified);
      yield* store.approve("/app", grants.slice(10), verified);
      expect(yield* store.missing("/app", grants)).toEqual(grants.slice(0, 10));
      expect(yield* store.missing("/other", grants.slice(0, 1))).toEqual([]);
    }),
  );
});

test("an approval that every start uses outlives a thousand edits of another one", async () => {
  const state = makeTestStateStore().service;
  const start = (...grants: readonly ApprovalGrant[]) =>
    requireProjectApprovals(state, { canonicalRoot: "/app", grants }, () => Effect.succeed(true));
  await Effect.runPromise(
    Effect.gen(function* () {
      for (let edit = 0; edit < 1000; edit += 1)
        yield* start(grantOf("bind:web"), grantOf("event:pre-start", `echo ${edit}`));
      const store = yield* makeHostApprovalStore(state);
      expect(yield* store.missing("/app", [grantOf("bind:web")])).toEqual([]);
    }),
  );
}, 30_000);

test("one request may need more approvals than a project keeps", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const grants = Array.from({ length: 1010 }, (_, at) => grantOf(`at:${at}`));
      yield* store.approve("/app", grants, verified);
      expect(yield* store.missing("/app", grants)).toEqual([]);
    }),
  );
});

test("Git credentials outlive any number of newer approvals", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const git = grantOf("git:repository");
      yield* store.approve("/app", [git], verified);
      yield* store.approve(
        "/app",
        Array.from({ length: 1010 }, (_, at) => grantOf(`at:${at}`)),
        verified,
      );
      expect(yield* store.missing("/app", [git])).toEqual([]);
    }),
  );
});

test("a yes for one project leaves another with more approvals than a project keeps", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const grants = Array.from({ length: 1010 }, (_, at) => grantOf(`at:${at}`));
      yield* store.approve("/other", grants, verified);
      yield* store.approve("/app", grants.slice(0, 1), verified);
      expect(yield* store.missing("/other", grants)).toEqual([]);
    }),
  );
});

test.each([
  ["app:trust --revoke", "revoke"],
  ["an app:trust that drops them", "replace"],
] as const)("a yes brings back nothing that %s took away during the question", async (_name, how) => {
  const state = makeTestStateStore().service;
  const [before, asked] = [grantOf("bind:web"), grantOf("event:pre-start")];
  const start = (decide: DecideProjectApproval) =>
    requireProjectApprovals(state, { canonicalRoot: "/app", grants: [before, asked] }, decide);
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(state);
      yield* store.approve("/app", [before], verified);
      const takeAway =
        how === "revoke" ? store.revoke("/app") : withProjectApprovalTransaction(Effect.void, "/app");
      const refusal = yield* Effect.flip(
        start(() => takeAway.pipe(Effect.orDie, Effect.provideService(StateStore, state), Effect.as(true))),
      );
      expect(refusal).toMatchObject({
        _tag: "HostApprovalRequiredError",
        message: expect.stringContaining("while Lando was asking"),
        items: [{ kind: "bind-mount" }],
      });
      expect(yield* store.missing("/app", [before, asked])).toEqual([before]);
      // The next run asks about it, and then goes on.
      yield* start(() => Effect.succeed(true));
      expect(yield* store.missing("/app", [before, asked])).toEqual([]);
    }).pipe(Effect.provideService(StateStore, state)),
  );
});

test("replacing a project's approvals keeps those that are asked for again and its Git ones", async () => {
  const state = makeTestStateStore().service;
  const [old, kept, git, added] = ["event:pre-start", "bind:0", "git:0", "bind:1"].map((scope) => ({
    scope,
    digests: [digest(scope)] as const,
    items: [{ kind: "bind-mount" as const, file: "/app/.lando.yml", path: [], describe: () => [] }] as const,
  })) as unknown as [ApprovalGrant, ApprovalGrant, ApprovalGrant, ApprovalGrant];
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(state);
      yield* store.approve("/app", [old, kept, git], verified);
      yield* store.approve("/other", [old], verified);
      yield* withProjectApprovalTransaction(
        requireProjectApprovals(state, { canonicalRoot: "/app", grants: [kept, added] }, () =>
          Effect.succeed(true),
        ),
        "/app",
      );
      expect(yield* store.missing("/app", [old, kept, git, added])).toEqual([old]);
      expect(yield* store.missing("/other", [old])).toEqual([]);
    }).pipe(Effect.provideService(StateStore, state)),
  );
});

test("replacing a project's approvals keeps one that another command saved meanwhile", async () => {
  const state = makeTestStateStore().service;
  const [old, meanwhile] = ["event:pre-start", "event:post-start"].map((scope) => ({
    scope,
    digests: [digest(scope)] as const,
  })) as readonly Grant[] as [Grant, Grant];
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(state);
      yield* store.approve("/app", [old], verified);
      const another = Effect.provideService(
        store.approve("/app", [meanwhile], verified),
        PendingProjectApprovals,
        undefined,
      );
      yield* withProjectApprovalTransaction(another, "/app");
      expect(yield* store.missing("/app", [old, meanwhile])).toEqual([old]);
    }).pipe(Effect.provideService(StateStore, state)),
  );
});

describe("an approval of the whole environment", () => {
  const environment = (name: string) => ({
    ...grantOf(`environment:${name}`),
    digests: [exposureDigest(name, [])] as const,
  });
  const [whole, one] = [environment("*"), environment("ONE")];

  test("covers every single variable, and not the other way around", async () => {
    const store = await Effect.runPromise(makeHostApprovalStore(makeTestStateStore().service));
    await Effect.runPromise(store.approve("/one", [one], verified));
    expect(await Effect.runPromise(store.missing("/one", [one, whole]))).toEqual([whole]);
    await Effect.runPromise(store.approve("/all", [whole], verified));
    expect(await Effect.runPromise(store.missing("/all", [one, whole]))).toEqual([]);
    expect(await Effect.runPromise(store.missing("/other", [one]))).toEqual([one]);
  });

  test("counts for a scratch app too", async () => {
    const state = makeTestStateStore().service;
    const scratch = {
      source: { root: "/app", identity: "app" } as never,
      full: false,
      trusted: false,
      answered: new Set<string>(),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeHostApprovalStore(state);
        yield* store.approve("/app", [whole], verified);
        expect(yield* store.missing("/app", [one])).toEqual([]);
      }).pipe(Effect.provideService(CurrentScratchApproval, scratch)),
    );
  });

  test("gives way to a single variable in a review of the project", async () => {
    const state = makeTestStateStore().service;
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeHostApprovalStore(state);
        const old = grantOf("event:pre-start");
        yield* store.approve("/app", [whole, old], verified);
        const questions: unknown[] = [];
        yield* withProjectApprovalTransaction(
          requireProjectApprovals(state, { canonicalRoot: "/app", grants: [one] }, ({ items }) => {
            questions.push(items);
            return Effect.succeed(true);
          }),
          "/app",
        );
        expect(questions).toHaveLength(1);
        expect(yield* store.missing("/app", [one, whole, old])).toEqual([whole, old]);
      }).pipe(Effect.provideService(StateStore, state)),
    );
  });

  test("outlives newer approvals while a variable relies on it", async () => {
    const store = await Effect.runPromise(makeHostApprovalStore(makeTestStateStore().service));
    await Effect.runPromise(store.approve("/app", [whole], verified));
    for (let edit = 0; edit < 3; edit += 1)
      await Effect.runPromise(
        store.approve(
          "/app",
          Array.from({ length: 500 }, (_, index) => grantOf(`runtime:${edit}-${index}`)),
          verified,
          [one],
        ),
      );
    expect(await Effect.runPromise(store.missing("/app", [one]))).toEqual([]);
  });
});
