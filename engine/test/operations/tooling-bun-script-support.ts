import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
