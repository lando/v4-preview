import { describe, expect, test } from "bun:test";
import { encodeStreamEventFrame } from "@lando/sdk/command-result";
import { LandoEvent, PreStartEvent } from "@lando/sdk/events";
import { ServiceName, StreamFrame } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

const CONTENT = "memory_limit = 1G\nupload_max_filesize = 512M\n";
const MASK = `[inline content: ${new TextEncoder().encode(CONTENT).length} bytes]`;

const inlineMount = {
  type: "inline",
  target: "/usr/local/etc/php/conf.d/zzz-landofile.ini",
  content: CONTENT,
  mode: 0o444,
  readOnly: true,
  origin: "service",
};

const preStart = Schema.decodeUnknownSync(PreStartEvent)({
  _tag: "pre-start",
  scope: "app",
  app: { kind: "user", id: "inline", root: "/srv/inline" },
  triggeredBy: "app:start",
  timestamp: "2026-12-07T00:00:00.000Z",
  plan: {
    id: "inline",
    name: "inline",
    slug: "inline",
    root: "/srv/inline",
    provider: "lando",
    services: {
      web: {
        name: "web",
        type: "php",
        provider: "lando",
        environment: {},
        processUser: { source: "image" as const },
        mounts: [inlineMount],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        extensions: {},
        metadata: { resolvedAt: "2026-12-07T00:00:00.000Z", source: ".lando.yml", runtime: 4 },
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    events: {},
    extensions: {},
    metadata: { resolvedAt: "2026-12-07T00:00:00.000Z", source: ".lando.yml", runtime: 4 },
  },
});

const redactor = createRedactor("secrets", { values: [] });

describe("inline mount content in redacted projections", () => {
  test("an event frame carries the content's size and digest, never the content", async () => {
    // When
    const line = await Effect.runPromise(
      encodeStreamEventFrame({
        event: preStart._tag,
        payload: preStart,
        redactor,
        payloadSchema: LandoEvent,
      }),
    );
    // Then
    expect(line).not.toContain("upload_max_filesize");
    const frame = Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line));
    if (frame._tag !== "event") throw new Error("expected an event frame");
    const event = Schema.decodeUnknownSync(PreStartEvent)(frame.payload);
    const mounts: unknown = event.plan.services[ServiceName.make("web")]?.mounts;
    expect(mounts).toEqual([{ ...inlineMount, content: MASK }]);
  });

  test("schema-free value redaction masks the content and keeps the mount's shape", () => {
    // When
    const redacted = redactor.redactValue({ mounts: [inlineMount] });
    // Then
    expect(redacted).toEqual({ mounts: [{ ...inlineMount, content: MASK }] });
  });

  test("masking an already masked projection keeps the original size and digest", () => {
    // When
    const twice = redactor.redactValue(redactor.redactValue(inlineMount));
    // Then
    expect(twice).toEqual({ ...inlineMount, content: MASK });
  });

  test("a content field outside an inline mount keeps ordinary redaction", () => {
    // Given
    const note = { type: "note", target: "/x", content: CONTENT, readOnly: true };
    // When / Then
    expect(redactor.redactValue(note)).toEqual(note);
  });
});
