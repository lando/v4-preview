import { expect } from "bun:test";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const MODES = ["full", "baked", "cwd"] as const;

/** An app that mounts a folder and reads a secret file, both given as absolute paths outside it. */
const writeApp = Effect.fnUntraced(function* (context: ScenarioContext) {
  const app = join(context.testDir, "app");
  const shared = join(context.testDir, "outside", "shared");
  yield* Effect.promise(async () => {
    await Bun.write(join(shared, "note.txt"), "shared-note\n");
    await Bun.write(join(context.testDir, "outside", "token.txt"), "outside-token\n");
    await Bun.write(
      join(app, ".lando.yml"),
      `name: absolute-mounts
runtime: 4
router:
  enabled: false
services:
  web:
    type: compose
    image: alpine:3.20
    command: ["sh", "-c", "cat /shared/note.txt; wc -c < /run/secrets/token; exec sleep infinity"]
    volumes:
      - type: bind
        source: ${JSON.stringify(shared)}
        target: /shared
    secrets: [token]
secrets:
  token:
    file: ${JSON.stringify(join(context.testDir, "outside", "token.txt"))}
`,
    );
  });
  return { app, shared };
});

const approve = Effect.fnUntraced(function* (context: ScenarioContext, cwd: string) {
  const trust = yield* context.runCli("lando app:trust --format=json", { cwd });
  expect(trust.exitCode, trust.stdout).toBe(0);
});

/** Forks the approved app in `mode`, and destroys the fork when `use` is done. */
const withFork = <A, E, R>(
  context: ScenarioContext,
  cwd: string,
  mode: (typeof MODES)[number],
  use: (id: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const started = yield* context.runCli(
      `lando scratch:start --fork --isolate=${mode} --detach --format=json`,
      { cwd },
    );
    expect(started.exitCode, `${mode}: ${started.stdout}`).toBe(0);
    const id: unknown = JSON.parse(started.stdout.trim().split("\n").at(-1) ?? "").result?.handle?.id;
    if (typeof id !== "string") throw new Error(`The ${mode} fork did not return a scratch ID.`);
    yield* use(id).pipe(
      Effect.ensuring(
        context.runCli(["lando", "scratch:destroy", id, "--yes"], { cwd }).pipe(
          Effect.tap(({ exitCode, stdout }) => Effect.sync(() => expect(exitCode, stdout).toBe(0))),
          Effect.orDie,
        ),
      ),
    );
  });

export const cases: readonly GuideCase[] = [
  {
    id: "absolute-mounts-pass-through",
    reason: "An approved app's absolute mount reaches a fork unchanged in every isolation mode (#4136)",
    tags: ["scratch", "mount", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const { app, shared } = yield* writeApp(context);
        yield* approve(context, app);
        for (const mode of MODES)
          yield* withFork(context, app, mode, (id) =>
            Effect.gen(function* () {
              const info = yield* context.runCli(["lando", "scratch:info", id, "--format=json"], {
                cwd: app,
              });
              expect(JSON.parse(info.stdout).result.mounts, mode).toContainEqual(
                expect.objectContaining({ service: "web", target: "/shared", source: shared }),
              );
            }),
          );
      }),
  },
  {
    id: "absolute-mounts-are-readable",
    reason:
      "A running fork reads the outside folder and secret file of its approved app in every mode (#4136)",
    tags: ["scratch", "mount", "approval"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const { app } = yield* writeApp(context);
        yield* approve(context, app);
        for (const mode of MODES)
          yield* withFork(context, app, mode, (id) =>
            Effect.gen(function* () {
              const logs = yield* context.runCli(["lando", "scratch:logs", id, "-s", "web"], { cwd: app });
              expect(logs.stdout, mode).toContain("shared-note");
              expect(logs.stdout, mode).toMatch(/\b14\b/u);
            }),
          );
      }),
  },
];
