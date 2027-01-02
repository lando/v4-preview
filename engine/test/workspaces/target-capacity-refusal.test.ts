import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;

test("reports and replays overcommit when an out-of-band start blocks a fresh create", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const existing = { ...h.create("existing"), cpus: 2, memoryBytes: GiB };
        yield* h.run(existing);
        yield* h.run({
          name: existing.name,
          workspaceId: existing.workspaceId,
          scope: h.scope,
          machine: h.machine,
          method: "stop",
          requestId: "stop-existing",
          generation: 1,
        });
        yield* h.target.setBudget({ cpus: 1, memoryBytes: 2 * GiB });
        h.running.add(existing.workspaceId);

        const candidate = { ...h.create("candidate"), cpus: 1, memoryBytes: GiB };
        const refusal = yield* Effect.flip(h.run(candidate));

        expect(
          yield* h.target.status({ origin: h.origin, scope: h.scope, workspaceId: existing.workspaceId }),
        ).toMatchObject({ workspace: { state: "running", claim: { cpus: 2, memoryBytes: GiB } } });
        expect(refusal).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "over-budget" });
        if (refusal._tag !== "WorkspaceAdmissionError") return yield* refusal;
        expect(refusal.context?.receipt.warnings).toEqual(["overcommitted"]);

        yield* h.target.setBudget({ cpus: 3, memoryBytes: 2 * GiB });
        expect(yield* Effect.flip(h.run(candidate))).toMatchObject({
          _tag: "WorkspaceAdmissionError",
          reason: "over-budget",
          context: { receipt: { warnings: ["overcommitted"] } },
        });
      }),
    ),
  ));
