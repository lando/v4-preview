import { expect, test } from "bun:test";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Stream } from "effect";
import { destroyApp } from "../../src/operations/destroy.ts";
import { stopApp } from "../../src/operations/stop.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

const yaml = `name: teardown-existing
runtime: 4
services:
  app:
    type: python:3.12
    command: python -m http.server
    stop_signal: SIGCHLD
`;

const events = Layer.succeed(
  EventService,
  EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.die("subscribeQueue not used"),
    subscribeWithHistory: () => Effect.never,
    waitFor: () => Effect.die("waitFor not used"),
    waitForAny: () => Effect.die("waitForAny not used"),
    query: () => Effect.succeed([]),
  }),
);

test("stop resolves the Landofile's desired app for existing containers", async () => {
  // Given a root with a stop-signal Landofile and no applied plan
  const h = await makeExistingPlanHarness({
    document: supervisedStopDocument({ name: "teardown-existing" }),
    yaml,
  });
  try {
    // When
    const result = await Effect.runPromise(
      withDiscoveryCwd(h.root, stopApp()).pipe(
        Effect.provide(Layer.mergeAll(h.layer, events, BunFileSystem.layer, emptySnapshotsLayer)),
      ),
    );
    // Then the unchanged result still names the app from the planned Landofile
    expect(result).toMatchObject({
      app: "teardown-existing",
      outcome: "unchanged",
      servicesStopped: [],
    });
  } finally {
    await h.cleanup();
  }
});

test("destroy resolves the Landofile's desired app for existing containers", async () => {
  // Given the same root with a stop-signal Landofile and no applied plan
  const h = await makeExistingPlanHarness({
    document: supervisedStopDocument({ name: "teardown-existing" }),
    yaml,
  });
  try {
    // When
    const result = await Effect.runPromise(
      withDiscoveryCwd(h.root, destroyApp({ yes: true })).pipe(
        Effect.provide(Layer.mergeAll(h.layer, events, BunFileSystem.layer, emptySnapshotsLayer)),
      ),
    );
    // Then the unchanged result still names the app from the planned Landofile
    expect(result).toMatchObject({
      app: "teardown-existing",
      outcome: "unchanged",
      servicesDestroyed: [],
    });
  } finally {
    await h.cleanup();
  }
});
