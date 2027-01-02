import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { StateStoreError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import { WORKSPACE_TARGET_VERSION, openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;

test.each([
  ["default", "workspace", { cpus: 1 }],
  ["default", "workspace", { memoryBytes: 2 * GiB }],
  ["explicit", "both", { cpus: 1 }],
  ["explicit", "both", { memoryBytes: 2 * GiB }],
  ["default", "receipt", { cpus: 1 }],
  ["default", "receipt", { memoryBytes: 2 * GiB }],
  ["default", "retired history", { cpus: 1 }],
  ["explicit", "both", { cpus: 2, limits: { memoryBytes: 4 * GiB } }],
  ["default", "both", { cpus: 2, limits: { cpus: 2 }, enforcement: "pending", enforcementReason: undefined }],
  ["default", "enforcement", { enforcement: "advisory", enforcementReason: "provider-unsupported" }],
] as const)("target validates the %s grant against changes to %s (%j)", (kind, changed, drift) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const create = h.create("one");
        const grant = { cpus: 2, memoryBytes: 4 * GiB };
        const intent =
          kind === "default"
            ? create
            : "cpus" in drift
              ? { ...create, cpus: grant.cpus }
              : { ...create, memoryBytes: grant.memoryBytes };
        const created = yield* h.run(intent);
        expect(created.workspace?.claim).toMatchObject(grant);
        yield* h.target.setBudget({ cpus: 1, memoryBytes: 2 * GiB });
        if (changed === "retired history") {
          const { workspaceId, name, scope, machine } = create;
          const owner = { workspaceId, name, scope, machine };
          yield* h.run({ ...owner, method: "start", generation: 1, requestId: "refresh-one" });
          yield* h.run({ ...owner, method: "stop", generation: 2, requestId: "stop-one" });
          yield* h.run({ ...owner, method: "remove", generation: 3, requestId: "remove-one" });
        }

        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const data = yield* bucket.get;
        const row = data?.requests.find(({ intent }) => intent.requestId === create.requestId);
        if (data === null || row?.result.state !== "settled") throw new Error("Expected the settled create.");
        const { receipt } = row.result;
        const { workspace } = receipt;
        if (workspace?.claim === undefined) throw new Error("Expected the settled create grant.");
        const altered = {
          ...row,
          result: {
            ...row.result,
            receipt: { ...receipt, workspace: { ...workspace, claim: { ...workspace.claim, ...drift } } },
          },
        };

        yield* Effect.promise(() =>
          writeFile(
            bucket.path,
            JSON.stringify({
              version: WORKSPACE_TARGET_VERSION,
              data: {
                ...data,
                workspaces:
                  changed === "workspace" || changed === "both"
                    ? data.workspaces.map((item) => ({ ...item, claim: { ...item.claim, ...drift } }))
                    : data.workspaces,
                requests: data.requests.map((request) =>
                  request === row && changed !== "workspace" ? altered : request,
                ),
              },
            }),
          ),
        );

        if (changed === "enforcement") {
          expect((yield* bucket.get)?.workspaces[0]?.claim).toMatchObject({
            ...grant,
            enforcement: "advisory",
            enforcementReason: "not-applied",
          });
        } else {
          const reopened = yield* Effect.result(bucket.get);
          expect(reopened._tag).toBe("Failure");
          expect(reopened).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "decode" },
          });
        }
      }),
    ),
  ),
);

test("a refused remove preserves the original grant of a partial create", () =>
  Effect.gen(function* () {
    const h = yield* fixture({
      after: ({ entry }) =>
        entry.step === "activate"
          ? Effect.fail(
              new WorkspaceUncertainError({
                reason: "outcome-unknown",
                message: "Activation acknowledgement was lost.",
                remediation: "Inspect activation before retrying.",
              }),
            )
          : Effect.void,
    });
    const create = h.create("one");
    const { workspaceId, name, scope, machine } = create;
    const grant = { cpus: 2, memoryBytes: 4 * GiB };
    expect(yield* Effect.result(h.run(create))).toMatchObject({
      _tag: "Failure",
      failure: {
        reason: "outcome-unknown",
        context: { receipt: { delivery: "unfinished", workspace: { state: "partial", claim: grant } } },
      },
    });
    const remove = {
      workspaceId,
      name,
      scope,
      machine,
      method: "remove",
      generation: 1,
      requestId: "remove-one",
    } as const;
    expect(yield* Effect.result(h.run(remove))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "WorkspaceRemoveRefusedError",
        reason: "not-stopped",
        context: { receipt: { delivery: "settled", workspace: { generation: 1, claim: grant } } },
      },
    });

    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const data = yield* bucket.get;
    if (data === null) throw new Error("Expected the persisted workspace target.");
    expect(data.requests.find(({ intent }) => intent.requestId === remove.requestId)?.result).toMatchObject({
      state: "settled",
      verdict: "refused",
      receipt: { workspace: { claim: grant } },
    });
    yield* Effect.promise(() =>
      writeFile(
        bucket.path,
        JSON.stringify({
          version: WORKSPACE_TARGET_VERSION,
          data: {
            ...data,
            workspaces: data.workspaces.map((item) =>
              item.id === workspaceId ? { ...item, claim: { ...item.claim, cpus: 1 } } : item,
            ),
          },
        }),
      ),
    );

    expect(yield* Effect.result(h.target.status({ workspaceId, scope, origin: h.origin }))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "decode" },
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  ["applies the limits", true, { enforcement: "per-container" }],
  [
    "can't apply them",
    false,
    { enforcement: "advisory", enforcementReason: "provider-unsupported", provider: "docker" },
  ],
] as const)("adopting an app that %s records what its own plan says", (_, applied, expected) =>
  Effect.gen(function* () {
    let outside = false;
    const h = yield* fixture({
      observe: () =>
        outside
          ? Effect.succeed({ runtime: "running", limits: { provider: "docker", applied } } as const)
          : undefined,
    });
    const create = { ...h.create("one"), cpus: 1, memoryBytes: 2 * GiB };
    const { workspaceId, name, scope, machine } = create;
    yield* h.run(create);
    yield* h.run({ workspaceId, name, scope, machine, method: "stop", generation: 1, requestId: "stop-one" });
    outside = true;
    yield* h.run(h.create("adopt"));

    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const adopted = (yield* bucket.get)?.workspaces.find(({ id }) => id === workspaceId);
    expect(adopted?.state).toBe("running");
    expect(adopted?.claim).toEqual({
      cpus: 1,
      memoryBytes: 2 * GiB,
      limits: { cpus: 1, memoryBytes: 2 * GiB },
      ...expected,
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["before Lando saw that it had stopped", false],
  ["after Lando saw that it had stopped", true],
])("a partial workspace whose app runs again %s records what its own plan says", (_, sawStopped) =>
  Effect.gen(function* () {
    let outside = false;
    const h = yield* fixture({
      before: ({ entry }) =>
        entry.step === "destroy"
          ? Effect.fail(new StateStoreError({ reason: "io", operation: "destroy", remediation: "Retry." }))
          : Effect.void,
      observe: () =>
        outside
          ? Effect.succeed({ runtime: "running", limits: { provider: "docker", applied: false } } as const)
          : undefined,
    });
    const create = { ...h.create("one"), cpus: 1 };
    const { workspaceId, name, scope, machine } = create;
    const subject = { workspaceId, name, scope, machine };
    yield* h.run(create);
    yield* h.run({ ...subject, method: "stop", generation: 1, requestId: "stop-one" });
    yield* Effect.result(h.run({ ...subject, method: "remove", generation: 2, requestId: "remove-one" }));
    if (sawStopped) yield* h.run(h.create("meanwhile"));
    outside = true;
    yield* h.run(h.create("other"));

    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const adopted = (yield* bucket.get)?.workspaces.find(({ id }) => id === workspaceId);
    expect(adopted).toMatchObject({
      state: "partial",
      held: true,
      claim: { enforcement: "advisory", enforcementReason: "provider-unsupported", provider: "docker" },
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("a row that was stored before limits stays readable", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    yield* h.run({ ...h.create("one"), cpus: 1 });
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const data = yield* bucket.get;
    yield* Effect.promise(() =>
      writeFile(
        bucket.path,
        JSON.stringify({ version: WORKSPACE_TARGET_VERSION, data }, (key, value) =>
          key === "claim"
            ? {
                cpus: value.cpus,
                memoryBytes: value.memoryBytes,
                enforcement: "advisory",
                enforcementReason: "provider-unsupported",
              }
            : value,
        ),
      ),
    );
    expect((yield* bucket.get)?.workspaces[0]?.claim).toMatchObject({
      cpus: 1,
      enforcementReason: "provider-unsupported",
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("an app with a claim from before limits that moves to a provider without them keeps them for later", () =>
  Effect.gen(function* () {
    let outside = false;
    const h = yield* fixture({
      observe: () =>
        outside
          ? Effect.succeed({ runtime: "running", limits: { provider: "docker", applied: false } } as const)
          : undefined,
    });
    const create = { ...h.create("one"), cpus: 1 };
    const { workspaceId, name, scope, machine } = create;
    yield* h.run(create);
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const data = yield* bucket.get;
    yield* Effect.promise(() =>
      writeFile(
        bucket.path,
        JSON.stringify({ version: WORKSPACE_TARGET_VERSION, data }, (key, value) =>
          key === "claim" ? { ...value, limits: undefined } : value,
        ),
      ),
    );
    yield* h.run({ workspaceId, name, scope, machine, method: "stop", generation: 1, requestId: "stop-one" });
    outside = true;
    yield* h.run(h.create("adopt"));

    const state = yield* bucket.get;
    expect(state?.workspaces.find(({ id }) => id === workspaceId)?.claim).toEqual({
      cpus: 1,
      memoryBytes: 4 * GiB,
      limits: { cpus: 1, memoryBytes: 4 * GiB },
      enforcement: "advisory",
      enforcementReason: "provider-unsupported",
      provider: "docker",
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("a partial workspace that finished its start follows a later start on another provider", () =>
  Effect.gen(function* () {
    let seen: WorkspaceObservation | undefined;
    const h = yield* fixture({
      observe: ({ id }) => (id === "one" && seen !== undefined ? Effect.succeed(seen) : undefined),
    });
    seen = { runtime: "unknown" };
    expect(yield* Effect.result(h.run({ ...h.create("one"), cpus: 1 }))).toMatchObject({ _tag: "Failure" });
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const row = Effect.map(bucket.get, (state) => state?.workspaces.find(({ id }) => id === "one"));
    expect(yield* row).toMatchObject({ state: "partial", activation: { enforcement: "per-container" } });

    seen = { runtime: "stopped", drained: true };
    yield* h.run(h.create("two"));
    expect(yield* row).toMatchObject({ state: "partial", held: false });
    seen = { runtime: "running", limits: { provider: "docker", applied: false } };
    expect((yield* h.run(h.create("three"))).warnings).toBeUndefined();
    expect(yield* row).toMatchObject({
      state: "partial",
      held: true,
      claim: { enforcement: "advisory", provider: "docker" },
      activation: { enforcement: "advisory" },
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("a request for fewer CPUs than an engine can limit is refused, but one that is stored stays readable", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const cpus = 0.005;
    const create = { ...h.create("one"), cpus: 1 };
    expect(yield* Effect.result(h.run({ ...create, cpus }))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkspaceMachineError", reason: "protocol" },
    });
    yield* h.run(create);
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const data = yield* bucket.get;
    yield* Effect.promise(() =>
      writeFile(
        bucket.path,
        JSON.stringify({ version: WORKSPACE_TARGET_VERSION, data }, (key, value) => {
          if (key === "claim")
            return {
              ...value,
              cpus,
              limits: undefined,
              enforcement: "advisory",
              enforcementReason: "not-applied",
            };
          if (key === "activation") return { ...value, enforcement: "advisory" };
          if (key !== "requests") return value;
          return value.map((request: { readonly intent: WorkspaceIntent }) => {
            const intent = { ...request.intent, cpus };
            return { ...request, intent, digest: intentDigest(intent) };
          });
        }),
      ),
    );
    expect((yield* bucket.get)?.requests[0]?.intent).toMatchObject({ cpus });
  }).pipe(Effect.scoped, Effect.runPromise));
