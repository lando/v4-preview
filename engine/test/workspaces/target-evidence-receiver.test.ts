import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { CompletedStep, StepCommand, StepEvidence } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import type { RepositoryPin, TargetWorkspace, WorkspaceStep } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

type CreateStep = "worktree" | "clear-staging" | "activate";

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
      case "worktree":
        return {
          step: entry.step,
          worktree: {
            root: join(this.root, "tree"),
            gitDir: join(workspace.repository.commonDir, "worktrees", workspace.id),
            directoryIdentity: workspace.id,
            registrationIdentity: workspace.id,
            branch: `lando/workspace/${workspace.name}`,
          },
        };
      case "clear-staging":
        return { step: entry.step };
      case "activate":
        return {
          step: entry.step,
          activation: { enforcement: "per-container", trust: "none-required", services: ["worker"] },
        };
      case "import":
      case "stop":
      case "destroy":
      case "prune":
        return undefined;
    }
  }

  private proofPath(id: string, step: WorkspaceStep) {
    return join(this.root, `${id}-${step}.proof`);
  }

  perform(command: StepCommand<WorkspaceStep>) {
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
    return Effect.sync(() =>
      existsSync(readiness)
        ? ({ runtime: "running" } as const)
        : ({ runtime: "stopped", drained: true } as const),
    );
  }
}

const createCapabilities = (h: Effect.Success<ReturnType<typeof fixture>>, interrupted?: CreateStep) => ({
  git: Object.assign(new CreateOwner(h.root, interrupted), {
    repository: () => Effect.succeed(h.repository),
    probeSource: () => Effect.succeed({ objects: "present" } as const),
    quarantine: unexpected,
    head: (workspace: TargetWorkspace) => Effect.succeed(workspace.commit),
  }),
  lifecycle: Object.assign(new CreateOwner(h.root, interrupted), {
    authorizeStart: () => Effect.void,
    resolveMaintenanceStop: unexpected,
    authorizeUse: unexpected,
    guardRemoval: unexpected,
  }),
  sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
});

test.each([
  ["worktree", []],
  ["clear-staging", ["worktree"]],
  ["activate", ["worktree", "clear-staging"]],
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
            completed: ["worktree", "clear-staging", "activate"],
            workspace: { generation: 1, state: "running", services: ["worker"] },
          });
        }),
      ),
    ),
);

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
