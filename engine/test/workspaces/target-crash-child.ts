import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceTargetCapabilities } from "@lando/engine/workspaces/capabilities";
import { WorkspaceIntent, intentDigest } from "@lando/engine/workspaces/intent";
import { makeWorkspaceTarget } from "@lando/engine/workspaces/target";
import { resolveLandoRoots } from "@lando/paths";
import { layerAt } from "@lando/state-store";
import { Effect, Schema } from "effect";

export const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
    timeout: 3_000,
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

if (import.meta.main) {
  const [root, encoded] = process.argv.slice(2);
  if (!root || !encoded) throw new TypeError("Expected a data root and frozen create request");
  const intent = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceIntent))(encoded);
  if (intent.method !== "create") throw new TypeError("Expected a create request");
  const repo = join(root, "repo");
  const slug = `${intent.name}-${intent.workspaceId.slice(3, 11).toLowerCase()}`;
  const directory = join(root, slug);
  const branch = `lando/workspace/${slug}`;
  const activations = join(root, "activations");
  const ready = join(root, "ready");
  const unexpected = () => Effect.die(new Error("Unexpected step in a local create"));

  const capabilities: WorkspaceTargetCapabilities = {
    sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
    git: {
      repository: () =>
        Effect.succeed({ root: repo, commonDir: join(repo, ".git"), directoryIdentity: "main" }),
      probeSource: () => Effect.succeed({ objects: "present" }),
      perform: ({ entry }) =>
        entry.step === "clear-staging" ? Effect.succeed({ step: entry.step }) : unexpected(),
      head: () => Effect.sync(() => git(directory, "rev-parse", "HEAD")),
      quarantine: unexpected,
      evidence: unexpected,
    },
    lifecycle: {
      perform: ({ entry, workspace }) =>
        Effect.promise(async () => {
          switch (entry.step) {
            case "worktree": {
              git(repo, "worktree", "add", "-q", "-b", branch, directory, workspace.commit);
              const gitDir = git(directory, "rev-parse", "--absolute-git-dir");
              return {
                step: entry.step,
                worktree: {
                  root: directory,
                  gitDir,
                  branch,
                  directoryIdentity: String(statSync(directory).ino),
                  registrationIdentity: String(statSync(gitDir).ino),
                },
              };
            }
            case "activate":
              appendFileSync(activations, `${workspace.id}:${workspace.generation}\n`);
              writeFileSync(ready, entry.token, { flag: "wx" });
              // Hold the operation locks after readiness but before returning proof to the journal.
              process.stdout.write("1");
              await Bun.stdin.text();
              throw new Error("Expected SIGKILL before activation returned");
            case "stop":
            case "destroy":
            case "prune":
              throw new Error(`Unexpected ${entry.step} during create`);
          }
        }),
      observe: () =>
        Effect.sync(() =>
          existsSync(activations) ? { runtime: "running" } : { runtime: "stopped", drained: true },
        ),
      evidence: ({ entry, workspace }) =>
        Effect.sync(() => {
          if (
            entry.step !== "activate" ||
            workspace.worktree?.root !== directory ||
            readFileSync(ready, "utf8") !== entry.token
          )
            return { outcome: "unknown" };
          return {
            outcome: "complete",
            completed: {
              step: entry.step,
              activation: { enforcement: "per-container", trust: "none-required", services: ["worker"] },
            },
          };
        }),
      authorizeStart: (workspace) => (workspace.worktree?.root === directory ? Effect.void : unexpected()),
      resolveMaintenanceStop: unexpected,
      authorizeUse: unexpected,
      guardRemoval: unexpected,
    },
  };
  const origin = { origin: "native", surface: "cli", repositoryRoot: repo } as const;
  const receipt = await Effect.runPromise(
    Effect.gen(function* () {
      const target = yield* makeWorkspaceTarget(capabilities);
      return yield* target
        .mutate({ origin, intent, digest: intentDigest(intent) })
        .pipe(
          Effect.catchTag("WorkspaceUncertainError", (error) =>
            error.reason === "outcome-unknown" && error.context
              ? Effect.succeed(error.context.receipt)
              : Effect.fail(error),
          ),
        );
    }).pipe(Effect.provide(layerAt(resolveLandoRoots({ userDataRoot: root })))),
  );
  process.stdout.write(JSON.stringify(receipt));
}
