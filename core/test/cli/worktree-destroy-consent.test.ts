import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { destroyAppWorktree, listAppWorktrees } from "@lando/engine/operations/app-worktree";
import { advanceProvision } from "@lando/engine/testing/state-store";
import { AbsolutePath } from "@lando/sdk/schema";
import { type ConfirmSpec, EventService, HostEnvironment, InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { worktreeDestroySpec } from "../../src/cli/command-specs/app-worktree.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";
import { atApp, storageTestApp } from "../_support/storage-reset-cli.ts";
import { prepareLinkedWorktree } from "./fixtures/recovery-refusals.ts";

const landofile = `name: feature
services:
  web:
    type: compose
    image: alpine
    volumes: [/data]
events:
  pre-destroy:
    - service: web
      cmd: backup
`;

const exercise = Effect.fnUntraced(function* (
  argv: readonly string[] | "library",
  answers: readonly boolean[],
  interrupted = true,
) {
  const source = yield* storageTestApp;
  const { linked, worktree } = yield* Effect.promise(async () =>
    prepareLinkedWorktree(source, await realpath(source.root), landofile),
  );
  return yield* atApp(
    worktree,
    Effect.gen(function* () {
      if (interrupted) {
        const digest = "a".repeat(64);
        const seed = {
          appRoot: AbsolutePath.make(linked),
          name: "feature",
          request: digest,
          source: digest,
          target: digest,
        };
        yield* advanceProvision(seed, { operation: "stage" });
        yield* advanceProvision(seed, { operation: "begin" });
      }
      const state = Effect.all({
        volumes: source.provider.provider.listVolumes({}),
        apps: listAppWorktrees(),
      });
      const before = yield* state;
      const prompts: ConfirmSpec[] = [];
      const destroy =
        argv === "library"
          ? destroyAppWorktree<never, never>({ name: "feature", volumes: true })
          : worktreeDestroySpec.run(
              compiledCommandInputFromArgv(worktreeDestroySpec.id, ["feature", ...argv]),
            );
      const result = yield* destroy.pipe(
        Effect.provideService(InteractionService, {
          ...makeTestInteractionService().service,
          isInteractive: Effect.succeed(true),
          confirm: (spec) =>
            Effect.sync(() => {
              prompts.push(spec);
              return answers[prompts.length - 1] ?? false;
            }),
        }),
        Effect.updateService(CliInvocation, (invocation) => ({ ...invocation, env: worktree.host.env })),
        Effect.provideService(HostEnvironment, { ...process.env, ...worktree.host.env }),
        Effect.result,
      );
      const events = yield* EventService;
      const warnings = yield* events.query("message.warn");
      const teardown = yield* events.query("pre-destroy");
      return { result, prompts, warnings, teardown, before, after: yield* state };
    }),
  );
});

test.each([{ argv: ["--volumes"] }, { argv: ["--purge", "--remove-git-worktree", "--force"] }])(
  "worktree destroy $argv cannot skip an interrupted seed's backup on generic approval alone",
  async ({ argv }) => {
    const { result, prompts, warnings, teardown, before, after } = await Effect.runPromise(
      Effect.scoped(exercise(argv, [true, false])),
    );
    expect(before.volumes).toHaveLength(1);
    expect(before.apps.worktrees.find(({ name }) => name === "feature")).toMatchObject({
      status: "active",
      provisioning: { phase: "writing" },
    });
    const warning = warnings.find(({ code }) => code === "LANDO_EVENTS_SKIPPED");
    if (!warning?.remediation || !warning.context?.reason) throw new Error("Missing seed warning");
    expect(warning.remediation).toContain("lando worktree:list");
    expect(result).toMatchObject({
      failure: {
        _tag: "LandofileEventsSkippedError",
        reason: warning.context.reason,
        remediation: warning.remediation,
      },
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.default).toBe(false);
    expect(prompts[1]?.message).toContain(warning.remediation);
    expect(prompts[1]?.message).toContain(warning.context.reason);
    expect(teardown).toBeEmpty();
    expect(after).toEqual(before);
  },
  15_000,
);

test.each([
  { label: "separate approval", argv: ["--volumes"], answers: [true, true], interrupted: true },
  { label: "explicit --yes", argv: ["--volumes", "--yes", "--format=json"], answers: [], interrupted: true },
  { label: "library request", argv: "library", answers: [], interrupted: true },
  { label: "available backup", argv: ["--volumes"], answers: [true], interrupted: false },
] as const)(
  "worktree destroy removes data without extra prompts: $label",
  async ({ argv, answers, interrupted }) => {
    const { result, prompts, after } = await Effect.runPromise(
      Effect.scoped(exercise(argv, answers, interrupted)),
    );
    expect(result).toMatchObject({ success: { dataVolumesRemoved: true } });
    expect(prompts).toHaveLength(answers.length);
    expect(after.volumes).toBeEmpty();
  },
  15_000,
);
