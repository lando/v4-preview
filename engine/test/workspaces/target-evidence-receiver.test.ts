import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StateStoreError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type {
  CompletedStep,
  StepCommand,
  StepEvidence,
  WorkspaceCapabilityError,
} from "../../src/workspaces/capabilities.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import type { RepositoryPin, TargetWorkspace, WorkspaceStep } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

type CreateStep = "checkout" | "activate";

const unexpected = () => Effect.die(new Error("Unexpected operation in a local create."));
const lostAck = () =>
  new StateStoreError({ reason: "io", operation: "mutate", remediation: "Resume the request." });

class CreateOwner {
  constructor(
    private readonly root: string,
    private readonly interrupted?: CreateStep,
  ) {}

  private completion({ entry, workspace }: StepCommand<WorkspaceStep>): CompletedStep | undefined {
    switch (entry.step) {
      case "checkout":
        return {
          step: entry.step,
          checkout: {
            root: join(this.root, "tree"),
            directoryIdentity: workspace.id,
            gitIdentity: workspace.id,
          },
        };
      case "activate":
        return {
          step: entry.step,
          activation: { enforcement: "per-container", trust: "none-required", services: ["worker"] },
        };
      case "stop":
        return { step: entry.step };
      case "destroy":
      case "prune":
        return undefined;
    }
  }

  private proofPath(id: string, step: WorkspaceStep) {
    return join(this.root, `${id}-${step}.proof`);
  }

  perform(command: StepCommand<WorkspaceStep>): Effect.Effect<CompletedStep, WorkspaceCapabilityError> {
    const completed = this.completion(command);
    if (completed === undefined) return unexpected();
    const path = this.proofPath(command.workspace.id, command.entry.step);
    // Exclusive creation makes replay of a completed effect fail, even with a fresh owner.
    return Effect.sync(() => writeFileSync(path, command.entry.token, { flag: "wx" })).pipe(
      Effect.andThen(
        command.entry.step === this.interrupted ? Effect.fail(lostAck()) : Effect.succeed(completed),
      ),
    );
  }

  evidence(command: StepCommand<WorkspaceStep>) {
    const path = this.proofPath(command.workspace.id, command.entry.step);
    const completed = this.completion(command);
    return Effect.sync((): StepEvidence => {
      if (!existsSync(path)) return { outcome: "not-applied" };
      if (completed === undefined || readFileSync(path, "utf8") !== command.entry.token)
        return { outcome: "unknown" };
      return { outcome: "complete", completed };
    });
  }

  observe(workspace: TargetWorkspace) {
    const readiness = this.proofPath(workspace.id, "activate");
    const stopped = this.proofPath(workspace.id, "stop");
    return Effect.sync(() =>
      existsSync(readiness) && !existsSync(stopped)
        ? ({ runtime: "running" } as const)
        : ({ runtime: "stopped", drained: true } as const),
    );
  }
}

const createCapabilities = (h: Effect.Success<ReturnType<typeof fixture>>, interrupted?: CreateStep) => ({
  git: {
    repository: () => Effect.succeed(h.repository),
    probeSource: () => Effect.succeed({ objects: "present" } as const),
    quarantine: unexpected,
    head: (workspace: TargetWorkspace) => Effect.succeed(workspace.commit),
  },
  lifecycle: Object.assign(new CreateOwner(h.root, interrupted), {
    authorizeStart: () => Effect.void,
    resolveMaintenanceStop: unexpected,
    authorizeUse: unexpected,
    guardRemoval: unexpected,
  }),
  sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
});

test.each([
  ["checkout", []],
  ["activate", ["checkout"]],
] as const)(
  "a fresh target resumes pending %s proof from a class owner without repeating the effect",
  (step, completed) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* fixture({ missing: true });
          const intent = h.create("one");
          const dispatch = { origin: h.origin, intent, digest: intentDigest(intent) };
          const makeTarget = (interrupted?: CreateStep) =>
            makeWorkspaceTarget(createCapabilities(h, interrupted)).pipe(Effect.provide(h.storeContext));
          const original = yield* makeTarget(step);
          expect(yield* Effect.result(original.mutate(dispatch))).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "io" },
          });

          const restarted = yield* makeTarget();
          expect(
            yield* restarted.status({
              origin: h.origin,
              scope: intent.scope,
              workspaceId: intent.workspaceId,
              requestId: intent.requestId,
            }),
          ).toMatchObject({ pending: { delivery: "unfinished", completed } });
          expect(yield* restarted.mutate(dispatch)).toMatchObject({
            requestId: intent.requestId,
            delivery: "settled",
            completed: ["checkout", "activate"],
            workspace: { generation: 1, state: "running", services: ["worker"] },
          });
        }),
      ),
    ),
);

test("a class owner's evidence settles a removal its destroy refused before deleting anything", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        class RefusingOwner extends CreateOwner {
          override perform(command: StepCommand<WorkspaceStep>) {
            return command.entry.step === "destroy"
              ? Effect.fail(
                  new WorkspaceRemoveRefusedError({
                    reason: "changed",
                    message: "The workspace changed.",
                    remediation: "Inspect the workspace.",
                  }),
                )
              : super.perform(command);
          }
        }

        const h = yield* fixture({ missing: true });
        const { git, sampleHeadroom, lifecycle } = createCapabilities(h);
        const target = yield* makeWorkspaceTarget({
          git,
          sampleHeadroom,
          lifecycle: Object.assign(new RefusingOwner(h.root), {
            authorizeStart: lifecycle.authorizeStart,
            resolveMaintenanceStop: unexpected,
            authorizeUse: unexpected,
            guardRemoval: () =>
              Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) } as const),
          }),
        }).pipe(Effect.provide(h.storeContext));
        const send = (intent: WorkspaceIntent) =>
          target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) });
        const create = h.create("one");
        const { workspaceId, name, scope, machine } = create;
        const base = { workspaceId, name, scope, machine };
        yield* send(create);
        yield* send({ ...base, requestId: "stop", method: "stop", generation: 1 });

        expect(
          yield* Effect.flip(send({ ...base, requestId: "remove", method: "remove", generation: 2 })),
        ).toMatchObject({
          reason: "changed",
          context: { receipt: { delivery: "settled", workspace: { state: "stopped" } } },
        });
      }),
    ),
  ));

test("a named sandbox create runs the class-owned sandbox resolver", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        class SandboxResolver {
          readonly resolved: string[] = [];

          resolveAgent(_repository: RepositoryPin, sandbox: string) {
            const resolved = this.resolved;
            return Effect.sync(() => {
              resolved.push(sandbox);
            });
          }
        }

        const h = yield* fixture({ missing: true });
        const agent = "worker";
        const intent = { ...h.create("one"), agent };
        const capabilities = Object.assign(new SandboxResolver(), createCapabilities(h));
        const target = yield* makeWorkspaceTarget(capabilities).pipe(Effect.provide(h.storeContext));

        expect(
          yield* target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
        ).toMatchObject({
          delivery: "settled",
          workspace: { sandbox: agent, state: "running" },
        });
        expect(capabilities.resolved).toEqual([agent]);
      }),
    ),
  ));
