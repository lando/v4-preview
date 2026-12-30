import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { WorkspaceUncertainError } from "@lando/sdk/errors";
import { Effect } from "effect";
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
            enforcement: "per-container",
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
