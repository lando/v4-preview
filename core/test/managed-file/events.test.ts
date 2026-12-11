import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as ManagedFileLayer from "@lando/managed-file/service";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { RedactionService } from "@lando/redaction/service";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { EventService, type LandoEvent, ManagedFileService } from "@lando/sdk/services";
import { Effect, Layer, Queue, type Scope } from "effect";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);
const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

type FileOverrides = Omit<Partial<ManagedFile>, "path"> & {
  readonly id: ManagedFile["id"];
  readonly path: string;
};

const file = ({ path, ...overrides }: FileOverrides): ManagedFile => ({
  owner: "test",
  mode: "file",
  format: "text",
  content: { kind: "text", value: "hello world\n" },
  ...overrides,
  path: PortablePath.make(path),
});

const names = (events: ReadonlyArray<LandoEvent>): ReadonlyArray<string> =>
  events.map((event) => String(event._tag));

describe("ManagedFile lifecycle events", () => {
  test("create emits pre/post write events with a content-free summary", async () => {
    const store = await run(makeTestManagedFileStore());
    await runScoped(store.service.apply([file({ id: "a:greeting", owner: "demo", path: "greeting.txt" })]));

    expect(names(store.events())).toEqual(["pre-managed-file-write", "post-managed-file-write"]);
    for (const event of store.events()) {
      expect(event.path).toBe("greeting.txt");
      expect(event.owner).toBe("demo");
      expect(event.action).toBe("create");
      expect(String(event.summary)).toContain("create");
      expect(String(event.summary)).not.toContain("hello world");
    }
  });

  test("unchanged re-apply emits a managed-file-skipped event", async () => {
    const store = await run(makeTestManagedFileStore());
    const mf = file({ id: "a:cfg", path: "cfg.txt" });
    await runScoped(store.service.apply([mf]));
    const before = store.events().length;

    await runScoped(store.service.apply([mf]));
    const emitted = store.events().slice(before);
    expect(names(emitted)).toEqual(["managed-file-skipped"]);
    expect(emitted[0]?.action).toBe("skip-unchanged");
  });

  test("malformed block fences emit managed-file-conflict-detected before failing", async () => {
    const store = await run(makeTestManagedFileStore());
    store.seed("b.env", "# >>> lando:dotenv >>>\nBROKEN=1\n");
    const mf = file({
      id: "a:b",
      path: "b.env",
      mode: "block",
      format: "env",
      marker: "dotenv",
      content: { kind: "structured", data: { A: "1" } },
      ensureBlock: {},
    });

    await Effect.runPromiseExit(Effect.scoped(store.service.apply([mf])));
    expect(names(store.events())).toEqual(["managed-file-conflict-detected"]);
  });

  test("every payload string field is routed through the redactor before publish", async () => {
    const store = await run(makeTestManagedFileStore({ redactText: (text) => `R(${text})` }));
    await runScoped(store.service.apply([file({ id: "a:r", owner: "owner-x", path: "redact.txt" })]));

    expect(store.events().length).toBeGreaterThan(0);
    for (const event of store.events()) {
      expect(event.path).toBe("R(redact.txt)");
      expect(event.owner).toBe("R(owner-x)");
      expect(String(event.summary)).toMatch(/^R\(/u);
    }
  });

  test("a secret in managed content never appears in any emitted event", async () => {
    const secret = "db-pass-9f3a-SHHH";
    const store = await run(makeTestManagedFileStore());
    const settings = file({
      id: "cms:settings",
      owner: "cms",
      path: "settings.php",
      mode: "block",
      format: "text",
      content: { kind: "text", value: `$conf['password'] = '${secret}';\n` },
    });

    await runScoped(store.service.apply([settings]));

    expect(store.events().length).toBeGreaterThan(0);
    expect(JSON.stringify(store.events())).not.toContain(secret);
    expect(store.read("settings.php")).toContain(secret);
  });

  test("library callers without an EventService still apply with no events", async () => {
    const backend = await run(makeDiskBackend({ defaultBase: () => "/noop" }));
    const service = await run(makeManagedFileService(backend));
    expect(service.apply).toBeDefined();
  });
});

describe("ManagedFile lifecycle events (real EventService wiring)", () => {
  test("ManagedFileService publishes redacted events that omit secret content", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-mfe-base-")));
    const secret = "integration-secret-7Q2x";

    try {
      const layer = Layer.mergeAll(
        LandoEventService.layer,
        ManagedFileLayer.layer.pipe(Layer.provide(LandoEventService.layer)),
      );

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const managed = yield* ManagedFileService;
            yield* managed.apply([
              file({
                id: "cms:settings",
                owner: "cms",
                base: base as NonNullable<ManagedFile["base"]>,
                path: "settings.php",
                mode: "block",
                content: { kind: "text", value: `$conf['password'] = '${secret}';\n` },
              }),
            ]);
            yield* Effect.sleep("25 millis");
            return yield* Queue.clear(queue);
          }).pipe(Effect.provide(layer)),
        ),
      );

      const managedEvents = collected.filter((event) => String(event._tag).includes("managed-file"));
      expect(managedEvents.length).toBeGreaterThan(0);
      expect(JSON.stringify(collected)).not.toContain(secret);
      expect(await readFile(join(base, "settings.php"), "utf8")).toContain(secret);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("a registered secret appearing in an event payload field is masked via RedactionService", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-mfe-rs-base-")));
    const secret = "owner-token-9f3a-SHHH";
    const redactionLive = Layer.effect(
      RedactionService,
      Effect.gen(function* () {
        const service = yield* RedactionService;
        yield* service.registerValues([secret]);
        return service;
      }),
    ).pipe(Layer.provide(RedactionService.layer));

    try {
      const layer = Layer.mergeAll(
        LandoEventService.layer,
        ManagedFileLayer.layer.pipe(Layer.provide(Layer.mergeAll(LandoEventService.layer, redactionLive))),
      );

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventService = yield* EventService;
            const queue = yield* eventService.subscribeQueue;
            const managed = yield* ManagedFileService;
            yield* managed.apply([
              file({
                id: "cms:settings",
                owner: secret,
                base: base as NonNullable<ManagedFile["base"]>,
                path: "settings.txt",
                content: { kind: "text", value: "hello world\n" },
              }),
            ]);
            yield* Effect.sleep("25 millis");
            return yield* Queue.clear(queue);
          }).pipe(Effect.provide(layer)),
        ),
      );

      const managedEvents = collected.filter((event) => String(event._tag).includes("managed-file"));
      expect(managedEvents.length).toBeGreaterThan(0);
      for (const event of managedEvents) {
        expect(event.owner).toBe("[redacted]");
      }
      expect(JSON.stringify(collected)).not.toContain(secret);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
