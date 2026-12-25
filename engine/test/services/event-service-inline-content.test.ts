import { expect, test } from "bun:test";
import { PreStartEvent } from "@lando/sdk/events";
import { EventService } from "@lando/sdk/services";
import { Effect, Queue, Schema } from "effect";
import * as Events from "../../src/services/event-service.ts";

const CONTENT = "memory_limit = 1G\nupload_max_filesize = 512M\n";
const metadata = { resolvedAt: "2026-12-07T00:00:00.000Z", source: ".lando.yml", runtime: 4 };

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
        mounts: [
          {
            type: "inline",
            target: "/etc/php.ini",
            content: CONTENT,
            mode: 0o444,
            readOnly: true,
            origin: "service",
          },
        ],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        extensions: {},
        metadata,
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    events: {},
    extensions: {},
    metadata,
  },
});

test("retained and delivered lifecycle events never carry inline mount content", async () => {
  // When
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const live = yield* events.subscribeWithHistory();
        yield* events.publish(preStart);
        const replay = yield* events.subscribeWithHistory();
        return {
          delivered: yield* Queue.clear(live.queue),
          retained: replay.history,
          queried: yield* events.query("pre-start"),
        };
      }),
    ).pipe(Effect.provide(Events.layer)),
  );
  // Then
  for (const projection of [seen.delivered, seen.retained, seen.queried]) {
    expect(projection).toHaveLength(1);
    expect(JSON.stringify(projection)).not.toContain("upload_max_filesize");
    expect(JSON.stringify(projection)).toContain("[inline content: ");
  }
});
