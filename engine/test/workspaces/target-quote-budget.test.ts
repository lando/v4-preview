import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Headroom } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;
const knownHeadroom = { detectedCpus: 8, availableMemoryBytes: 8 * GiB };
const setup = (headroom: Headroom) =>
  Effect.gen(function* () {
    const h = yield* fixture();
    yield* h.run({ ...h.create("existing"), cpus: 1, memoryBytes: GiB });
    const unexpected = () => Effect.die(new Error("Capacity checks should not dispatch workspace work."));
    const target = yield* makeWorkspaceTarget({
      sampleHeadroom: Effect.succeed(headroom),
      lifecycle: {
        observe: () => Effect.succeed({ runtime: "running" }),
        perform: unexpected,
        evidence: unexpected,
        resolveMaintenanceStop: unexpected,
        guardRemoval: unexpected,
        authorizeStart: unexpected,
        authorizeUse: unexpected,
      },
      git: {
        repository: unexpected,
        probeSource: unexpected,
        quarantine: unexpected,
        head: unexpected,
      },
    }).pipe(Effect.provide(h.storeContext));
    const intent = h.create("candidate");
    return { ...h, target, request: { origin: h.origin, intent } };
  });

test.each([
  ["cannot detect physical memory", knownHeadroom],
  [
    "detects physical memory below the budget floor",
    { ...knownHeadroom, detectedMemoryBytes: 512 * 1024 ** 2 - 1 },
  ],
] as const)("quote returns a refusal, not a guessed budget or claim, when the host %s", (_name, sample) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { target, request } = yield* setup(sample);
        expect(yield* target.quote(request)).toEqual({
          mode: "local",
          candidates: [
            {
              machine: "local",
              verdict: "refused",
              reason: "budget-unknown",
              claimed: { cpus: 1, memoryBytes: GiB },
              headroom: sample,
            },
          ],
        });
      }),
    ),
  ),
);

test("quote uses the detected budget to default the same create request on a healthy host", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { target, request } = yield* setup({ ...knownHeadroom, detectedMemoryBytes: 16 * GiB });
        expect((yield* target.quote(request)).candidates).toMatchObject([
          {
            machine: "local",
            verdict: "fits",
            reason: "first-fit",
            budget: { cpus: 8, memoryBytes: 8 * GiB },
            claimed: { cpus: 1, memoryBytes: GiB },
            requested: { cpus: 2, memoryBytes: 4 * GiB, enforcement: "pending" },
          },
        ]);
      }),
    ),
  ));

test("admits two default workspaces on a host with 4 logical CPUs and 16 GiB", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture({
          detectedCpus: 4,
          detectedMemoryBytes: 16 * GiB,
          availableMemoryBytes: 8 * GiB,
        });

        const first = yield* h.run(h.create("one"));
        const second = yield* h.run(h.create("two"));

        expect([first.workspace, second.workspace]).toMatchObject([
          { workspaceId: "one", state: "running", claim: { cpus: 2, memoryBytes: 4 * GiB } },
          { workspaceId: "two", state: "running", claim: { cpus: 2, memoryBytes: 4 * GiB } },
        ]);
      }),
    ),
  ));

test("mutate refuses an unknown budget without creating or changing workspace claims", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { target, request, scope, origin } = yield* setup(knownHeadroom);
        const list = target
          .list({ scope, origin })
          .pipe(
            Effect.map((workspaces) => workspaces.map(({ workspaceId, claim }) => ({ workspaceId, claim }))),
          );
        const before = yield* list;
        expect(before).toMatchObject([{ workspaceId: "existing", claim: { cpus: 1, memoryBytes: GiB } }]);

        const failure = yield* Effect.flip(
          target.mutate({ ...request, digest: intentDigest(request.intent) }),
        );

        expect(failure).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "budget-unknown" });
        expect(yield* list).toEqual(before);
      }),
    ),
  ));
