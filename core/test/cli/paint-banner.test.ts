import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { renderJsonLine, renderPlainLine } from "@lando/renderer-lando/format";
import { PaintBannerEvent } from "@lando/sdk/events";
import { StreamFrame } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { landoRenderer } from "../../src/cli/renderer/bundled-renderers.ts";

describe("Explicit paint.banner event presentation", () => {
  const banner = "▲ Starting app:start (using lando runtime)…";

  const buildBannerEvent = (): unknown =>
    Schema.decodeUnknownSync(PaintBannerEvent)({
      _tag: "paint.banner",
      banner,
      timestamp: "2026-05-19T12:00:00.000Z",
    });

  test("plain renderLine suppresses paint.banner narration", () => {
    const event = buildBannerEvent();
    expect(renderPlainLine(event as never)).toBeNull();
  });

  test("json renderLine returns one NDJSON line for paint.banner", () => {
    const event = buildBannerEvent();
    const line = renderJsonLine(event as never);
    expect(line).not.toBeNull();
    if (line === null) throw new Error("expected JSON line");
    const parsed = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line));
    expect(parsed._tag).toBe("event");
    if (parsed._tag !== "event") throw new Error("expected event frame");
    expect(parsed.event).toBe("paint.banner");
    expect((parsed.payload as { readonly banner?: string }).banner).toBe(banner);
  });

  test("plain Layer consumes paint.banner without re-emitting on stdout", async () => {
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const events = yield* EventService;
      yield* events.publish(buildBannerEvent() as never);
      yield* Effect.sleep("20 millis");
    });
    const layer = Layer.provideMerge(RendererRuntime.layerPlain(io), LandoEventService.layer);
    await Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(layer))));

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe("");
  });

  test("lando line mode also consumes paint.banner without re-emitting", async () => {
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const events = yield* EventService;
      yield* events.publish(buildBannerEvent() as never);
      yield* Effect.sleep("20 millis");
    });
    const layer = Layer.provideMerge(landoRenderer.makeEventConsumer(io), LandoEventService.layer);
    await Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(layer))));

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe("");
  });

  test("json Layer emits exactly one NDJSON line for paint.banner on stderr", async () => {
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const events = yield* EventService;
      yield* events.publish(buildBannerEvent() as never);
      yield* Effect.sleep("20 millis");
    });
    const layer = Layer.provideMerge(RendererRuntime.layerJson(io), LandoEventService.layer);
    await Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(layer))));

    expect(io.stdout()).toBe("");
    const lines = io.stderrLines();
    expect(lines.length).toBe(1);
    const firstLine = lines[0];
    if (firstLine === undefined) throw new Error("expected NDJSON line");
    const parsed = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(firstLine));
    expect(parsed._tag).toBe("event");
    if (parsed._tag !== "event") throw new Error("expected event frame");
    expect(parsed.event).toBe("paint.banner");
    expect((parsed.payload as { readonly banner?: string }).banner).toBe(banner);
  });

  test("plain Layer suppresses repeated paint.banner events", async () => {
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const events = yield* EventService;
      yield* events.publish(buildBannerEvent() as never);
      yield* events.publish(buildBannerEvent() as never);
      yield* Effect.sleep("20 millis");
    });
    const layer = Layer.provideMerge(RendererRuntime.layerPlain(io), LandoEventService.layer);
    await Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(layer))));

    expect(io.stdout()).toBe("");
  });
});
