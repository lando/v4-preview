import { spyOn } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EventService, type LandoEvent, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Queue, Stream } from "effect";
import { projectScriptApprovalLayer } from "../../src/project-approval/scripts.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";
import { admitPublishedEvent } from "../_support/event-service-double.ts";

const nonInteractiveRepl = (): never => {
  throw new TypeError("Interactive host tooling is unavailable in tests.");
};

export const scriptHostLayer = BunShellRunner.layerWithPrivateFileAccess(nonInteractiveRepl).pipe(
  Layer.provideMerge(Layer.merge(PrivateFileAccessService.layer, BunProcessRunner.layer)),
);

export const approvedScriptFixture = (root: string) => {
  const canonical = realpathSync(root);
  return projectScriptApprovalLayer(({ appRoot }) => Effect.succeed(appRoot === canonical)).pipe(
    Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)),
  );
};

interface FixtureScriptOutput {
  readonly stdout: string | ReadableStream<Uint8Array>;
  readonly stderr?: string | ReadableStream<Uint8Array>;
  readonly exitCode?: number;
  readonly finished?: Promise<number>;
  readonly kill?: () => void;
}

const fakeScriptOutput = (
  output: (env: Readonly<Record<string, string | undefined>>, args: readonly string[]) => FixtureScriptOutput,
) =>
  spyOn(Bun, "spawn").mockImplementation((argv, options) => {
    const scriptIndex = argv[1] === "--no-orphans" ? 2 : 1;
    const script = argv[scriptIndex];
    if (
      argv[0] !== process.execPath ||
      options?.env?.BUN_BE_BUN !== "1" ||
      script === undefined ||
      !basename(dirname(script)).startsWith("lando-approved-script-")
    )
      throw new Error("Unexpected spawn while recording fixture script output");
    const pipe = (text: string | ReadableStream<Uint8Array>) =>
      typeof text === "string"
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          })
        : text;
    const result = output(options.env, argv.slice(scriptIndex + 1));
    let exitCode = result.finished === undefined ? (result.exitCode ?? 0) : null;
    const exited =
      result.finished?.then((code) => {
        exitCode = code;
        return code;
      }) ?? Promise.resolve(result.exitCode ?? 0);
    return {
      stdout: pipe(result.stdout),
      stderr: pipe(result.stderr ?? ""),
      stdin: undefined,
      get exitCode() {
        return exitCode;
      },
      signalCode: null,
      exited,
      kill:
        result.kill ??
        (() => {
          throw new Error("Unexpected cancellation of script fixture");
        }),
    } as ReturnType<typeof Bun.spawn>;
  });

export const withScriptOutput = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  output: Parameters<typeof fakeScriptOutput>[0],
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fakeScriptOutput(output)),
    () => effect,
    (spawn) => Effect.sync(() => spawn.mockRestore()),
  );

export const withBunScript = async <T>(content: string, run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-script-input-"));
  try {
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(join(root, ".lando/scripts/probe.bun.sh"), content);
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

export const recordingScriptEvents = (events: LandoEvent[]) =>
  EventService.of({
    // The double reuses the production admission, so a repeated warning is refused here too.
    publish: (event: LandoEvent) =>
      admitPublishedEvent(event).pipe(
        Effect.flatMap((admitted) =>
          admitted
            ? Effect.sync(() => {
                events.push(event);
              })
            : Effect.void,
        ),
      ),
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<never>(),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  });
