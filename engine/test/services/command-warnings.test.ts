import { describe, expect, test } from "bun:test";
import { MessageWarnEvent, commandWarningEvent } from "@lando/sdk/events";
import type { CommandWarning, LandoCommandWarning } from "@lando/sdk/schema";
import { EventService, type EventServiceShape, type LandoEvent } from "@lando/sdk/services";
import { DateTime, Effect, Queue, Schema } from "effect";

import {
  CommandWarnings,
  type CommandWarningsShape,
  EventSubscriptionSeed,
  captureCommandWarnings,
  commandWarningFromEvent,
  makeCommandWarnings,
  observeCommandWarning,
  publishCommandWarnings,
} from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { EventDispatchScope } from "../../src/services/event-service.ts";
import { republishCommandWarnings } from "../../src/services/republish-command-warnings.ts";

const timestamp = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
/** The plan's per-invocation bound, from the requirement rather than the collector. */
const warningLimit = 100;
const omissionCode = "LANDO_WARNINGS_OMITTED";

const coded = {
  code: "LANDO_SERVICE_NOT_RESUMED",
  message: "Database did not resume.",
  remediation: "Run `lando start`.",
  context: { service: "db" },
} satisfies LandoCommandWarning;

const uncodedEvent = (message: string, remediation?: string): MessageWarnEvent =>
  MessageWarnEvent.make({
    body: message,
    ...(remediation === undefined ? {} : { remediation }),
    timestamp,
  });

const uncodedWarning = (message: string, remediation?: string): CommandWarning => ({
  code: "LANDO_MESSAGE_WARN",
  message,
  ...(remediation === undefined ? {} : { remediation }),
});

const isWarn = (event: LandoEvent): boolean => event._tag === "message.warn";

interface Invocation<A> {
  readonly value: A;
  readonly delivered: ReadonlyArray<LandoEvent>;
  readonly recorded: ReadonlyArray<CommandWarning>;
}

/**
 * Publishes through the real event layer under `collector` and reports what an invocation's
 * subscriber and its collector each saw.
 */
const runInvocation = <A, E>(
  collector: CommandWarningsShape | undefined,
  body: (events: EventServiceShape) => Effect.Effect<A, E>,
): Promise<Invocation<A>> => {
  const invocation = Effect.scoped(
    Effect.gen(function* () {
      const events = yield* EventService;
      const subscription = yield* events.subscribeWithHistory({ capacity: 256 });
      const value = yield* body(events);
      const delivered = (yield* Queue.clear(subscription.queue)).filter(isWarn);
      const recorded: ReadonlyArray<CommandWarning> = collector === undefined ? [] : yield* collector.list;
      return { value, delivered, recorded };
    }),
  ).pipe(Effect.provide(Events.layerRuntime));
  return Effect.runPromise(
    collector === undefined ? invocation : invocation.pipe(Effect.provideService(CommandWarnings, collector)),
  );
};

describe("one warning publisher", () => {
  test("deduplicates issue objects by members and retains distinct issue lists", async () => {
    const collector = makeCommandWarnings();
    const source = { layer: "env" as const, variable: "LANDO_TEST_SETTING", path: ["setting"] };
    const issue = { path: ["setting"], message: "Invalid setting.", source };
    const other = { ...issue, suggestion: "Unset the setting." };
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      Effect.gen(function* () {
        yield* events.publish(
          MessageWarnEvent.make({
            body: coded.message,
            code: coded.code,
            context: coded.context,
            issues: [issue],
            timestamp,
          }),
        );
        yield* events.publish(
          MessageWarnEvent.make({
            body: coded.message,
            code: coded.code,
            context: coded.context,
            issues: [{ source, message: issue.message, path: issue.path }],
            timestamp,
          }),
        );
        yield* events.publish(
          MessageWarnEvent.make({
            body: coded.message,
            code: coded.code,
            context: coded.context,
            issues: [other],
            timestamp,
          }),
        );
        issue.path[0] = "mutated";
        source.path[0] = "mutated";
      }),
    );
    expect(recorded.map((warning) => warning.issues)).toEqual([
      [
        {
          path: ["setting"],
          message: "Invalid setting.",
          source: { layer: "env", variable: "LANDO_TEST_SETTING", path: ["setting"] },
        },
      ],
      [
        {
          path: ["setting"],
          message: "Invalid setting.",
          source: { layer: "env", variable: "LANDO_TEST_SETTING", path: ["setting"] },
          suggestion: "Unset the setting.",
        },
      ],
    ]);
    expect(delivered).toHaveLength(2);
  });
  test("the helper publishes one coded event and records the warning once", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const { delivered, recorded } = await runInvocation(collector, () =>
      Effect.andThen(publishCommandWarnings([coded]), publishCommandWarnings([coded])),
    );
    // Then
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      _tag: "message.warn",
      body: "Database did not resume.",
      code: "LANDO_SERVICE_NOT_RESUMED",
      remediation: "Run `lando start`.",
      context: { service: "db" },
    });
    expect(recorded).toEqual([coded]);
  });

  test("a plugin publishing the same coded event twice reaches consumers once", async () => {
    // Given
    const collector = makeCommandWarnings();
    const event = MessageWarnEvent.make({
      body: coded.message,
      code: "FIXTURE_QUOTA_LOW",
      remediation: coded.remediation,
      context: { used: "95" },
      timestamp,
    });
    // When
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      Effect.andThen(events.publish(event), events.publish(event)),
    );
    // Then
    expect(delivered).toEqual([event]);
    expect(recorded).toEqual([{ ...coded, code: "FIXTURE_QUOTA_LOW", context: { used: "95" } }]);
  });

  test("an uncoded notice is deduped by its exact text and reported as LANDO_MESSAGE_WARN", async () => {
    // Given
    const collector = makeCommandWarnings();
    const event = MessageWarnEvent.make({ body: "Free-form notice.", timestamp });
    // When
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      Effect.andThen(events.publish(event), events.publish(event)),
    );
    // Then
    expect(delivered).toHaveLength(1);
    expect(recorded).toEqual([{ code: "LANDO_MESSAGE_WARN", message: "Free-form notice." }]);
  });

  test.each([
    ["helper first", true],
    ["direct publication first", false],
  ])("one warning from both paths is delivered once (%s)", async (_label, helperFirst) => {
    // Given: a plugin publishes the same wire shape the helper would
    const collector = makeCommandWarnings();
    const event = commandWarningEvent(coded, timestamp);
    const helper = publishCommandWarnings([coded]);
    // When
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      helperFirst
        ? Effect.andThen(helper, events.publish(event))
        : Effect.andThen(events.publish(event), helper),
    );
    // Then
    expect(delivered).toHaveLength(1);
    expect(recorded).toEqual([coded]);
  });

  test("the same code with different context is reported twice", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const { delivered, recorded } = await runInvocation(collector, () =>
      publishCommandWarnings([coded, { ...coded, context: { service: "cache" } }]),
    );
    // Then
    expect(delivered).toHaveLength(2);
    expect(recorded).toHaveLength(2);
  });

  test("without a collector every publication is delivered and nothing is recorded", async () => {
    // Given / When
    const { delivered, recorded } = await runInvocation(undefined, () =>
      Effect.andThen(publishCommandWarnings([coded]), publishCommandWarnings([coded])),
    );
    // Then
    expect(delivered).toHaveLength(2);
    expect(recorded).toEqual([]);
  });

  test("a warning published with no event service is never spent on the collector", async () => {
    // Given: admission belongs to the commit, so a publication that never reaches a bus records nothing
    const collector = makeCommandWarnings();
    // When
    const exit = await Effect.runPromise(
      Effect.exit(publishCommandWarnings([coded]).pipe(Effect.provideService(CommandWarnings, collector))),
    );
    // Then
    expect(exit._tag).toBe("Success");
    expect(await Effect.runPromise(collector.list)).toEqual([]);
  });

  test("a helper publish never fails the command when the event service does", async () => {
    // Given: an event service whose publish fails
    const failing = {
      publish: () => Effect.fail(new Error("event bus unavailable")),
    } as unknown as EventServiceShape;
    // When
    const exit = await Effect.runPromise(Effect.exit(publishCommandWarnings([coded], { events: failing })));
    // Then
    expect(exit._tag).toBe("Success");
  });

  test("a capture records its own warnings and leaves the invocation's collector alone", async () => {
    // Given
    const outer = makeCommandWarnings();
    const pluginEvent = MessageWarnEvent.make({
      body: "Check quota.",
      context: { account: "workspace" },
      timestamp,
    });
    const warning = {
      code: "LANDO_MESSAGE_WARN",
      message: "Check quota.",
      context: { account: "workspace" },
    };
    // When
    const { value, delivered, recorded } = await runInvocation(outer, (events) =>
      Effect.gen(function* () {
        const capture = yield* captureCommandWarnings(events.publish(pluginEvent));
        const outerSoFar = yield* outer.list;
        yield* republishCommandWarnings(capture.warnings);
        return { capture, outerSoFar };
      }),
    );
    // Then: nothing reaches people from the capture, and the republished warning does once
    expect(value.capture.warnings).toEqual([warning]);
    expect(value.capture.omitted).toBe(0);
    expect(value.outerSoFar).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).not.toHaveProperty("code");
    expect(recorded).toEqual([warning]);
  });

  test("one retained service carries each fiber's warnings to its own collector", async () => {
    // Given: a service retained at layer build, as a plugin layer keeps it
    const first = makeCommandWarnings();
    const second = makeCommandWarnings();
    const lists = await Effect.runPromise(
      Effect.gen(function* () {
        const retained = yield* EventService;
        const publishInto = (collector: CommandWarningsShape, event: MessageWarnEvent) =>
          retained.publish(event).pipe(Effect.provideService(CommandWarnings, collector));
        yield* Effect.all(
          [publishInto(first, uncodedEvent("first")), publishInto(second, uncodedEvent("second"))],
          { concurrency: 2 },
        );
        return { first: yield* first.list, second: yield* second.list };
      }).pipe(Effect.provide(Events.layerRuntime)),
    );
    // Then
    expect(lists.first).toEqual([uncodedWarning("first")]);
    expect(lists.second).toEqual([uncodedWarning("second")]);
  });

  test("a refused duplicate is absent from the invocation's event history", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const history = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* publishCommandWarnings([coded]);
        yield* publishCommandWarnings([coded]);
        return yield* events.query("message.warn");
      }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
    );
    // Then
    expect(history).toHaveLength(1);
  });
});

describe("admission at commit", () => {
  test("an invalid duplicate is refused even after the warning was admitted", async () => {
    // Given: a valid coded warning, then the same warning with an undeclared field
    const collector = makeCommandWarnings();
    const invalid = {
      _tag: "message.warn" as const,
      body: coded.message,
      code: coded.code,
      remediation: coded.remediation,
      context: coded.context,
      timestamp,
      severity: "warn",
    };
    // When
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* publishCommandWarnings([coded]);
        return yield* Effect.exit(events.publish(invalid as unknown as LandoEvent));
      }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
    );
    // Then
    expect(exit._tag).toBe("Failure");
    expect(await Effect.runPromise(collector.list)).toEqual([coded]);
  });

  test("a malformed warning never takes the identity of the valid one it imitates", async () => {
    // Given: an excess-key warning first, then the valid warning it copies
    const collector = makeCommandWarnings();
    const malformed = {
      _tag: "message.warn" as const,
      body: coded.message,
      code: coded.code,
      remediation: "Not the real remediation.",
      context: coded.context,
      timestamp,
      severity: "warn",
    };
    // When
    const { value, delivered, recorded } = await runInvocation(collector, (events) =>
      Effect.gen(function* () {
        const refused = yield* Effect.exit(events.publish(malformed as unknown as LandoEvent));
        yield* publishCommandWarnings([coded]);
        return refused;
      }),
    );
    // Then: the invalid publication leaves no trace, so the valid one is reported once
    expect(value._tag).toBe("Failure");
    expect(delivered).toHaveLength(1);
    expect(recorded).toEqual([coded]);
  });

  test("two concurrent publications of one warning reach consumers once", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When: both fibers publish the same warning at once
    const { delivered, recorded } = await runInvocation(collector, () =>
      Effect.all([publishCommandWarnings([coded]), publishCommandWarnings([coded])], { concurrency: 2 }),
    );
    // Then
    expect(delivered).toHaveLength(1);
    expect(recorded).toEqual([coded]);
  });

  test("a dispatch failure after the commit keeps the warning reported once", async () => {
    // Given: a manifest registration whose dispatch fails after the publication is committed
    const collector = makeCommandWarnings();
    const event = commandWarningEvent(coded, timestamp);
    // When
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        const failed = yield* Effect.exit(
          events.publish(event).pipe(
            Effect.provideService(EventDispatchScope, {
              hasSubscribers: () => true,
              dispatch: () => Effect.die(new Error("dispatch failed")),
            }),
          ),
        );
        const again = yield* Effect.exit(events.publish(event));
        return { failed, again, history: yield* events.query("message.warn") };
      }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
    );
    // Then: the commit stands, so the retry is refused rather than delivered twice
    expect(outcome.failed._tag).toBe("Failure");
    expect(outcome.again._tag).toBe("Success");
    expect(outcome.history).toHaveLength(1);
    expect(await Effect.runPromise(collector.list)).toEqual([coded]);
  });
});

describe("warning identity", () => {
  test("an absent context and an empty one are the same warning", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const pluginEvent = MessageWarnEvent.make({ code: "FIXTURE", body: "notice", timestamp });
    const { recorded } = await runInvocation(collector, (events) =>
      Effect.andThen(events.publish(pluginEvent), events.publish({ ...pluginEvent, context: {} })),
    );
    // Then: the first publication wins
    expect(recorded).toEqual([{ code: "FIXTURE", message: "notice" }]);
  });

  test("equal bodies with different remediation are different uncoded warnings", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const { recorded } = await runInvocation(collector, (events) =>
      Effect.andThen(
        events.publish(uncodedEvent("notice")),
        events.publish(uncodedEvent("notice", "Fix it.")),
      ),
    );
    // Then
    expect(recorded).toEqual([uncodedWarning("notice"), uncodedWarning("notice", "Fix it.")]);
  });

  test("the first of two warnings with the same code and context wins", async () => {
    // Given
    const collector = makeCommandWarnings();
    // When
    const { recorded } = await runInvocation(collector, () =>
      publishCommandWarnings([coded, { ...coded, message: "Database remains stopped." }]),
    );
    // Then
    expect(recorded).toEqual([coded]);
  });

  test("a warning round-trips through the event in its encoded and decoded shape", () => {
    // Given: one warning with every field, and one with none beyond its message
    const bare = uncodedEvent("Free-form notice.");
    const decoded = commandWarningEvent(coded, timestamp);
    // When / Then: both event shapes decode back to the warning that was published
    expect(commandWarningFromEvent(decoded)).toEqual(coded);
    expect(commandWarningFromEvent({ ...decoded, timestamp: DateTime.formatIso(timestamp) })).toEqual(coded);
    expect(commandWarningFromEvent(bare)).toEqual(uncodedWarning("Free-form notice."));
    expect(commandWarningFromEvent({ ...decoded, context: {} })).toEqual({
      ...coded,
      context: {},
    });
  });

  test("an event that is not a well-formed warning decodes to nothing", () => {
    // Given: a warning whose context value is not a string
    const event = { _tag: "message.warn", body: "notice", context: { used: 95 }, timestamp };
    // When / Then
    expect(commandWarningFromEvent(event as unknown as LandoEvent)).toBeUndefined();
  });
});

describe("warning bound", () => {
  test("an oversized issue omits the whole warning", async () => {
    const collector = makeCommandWarnings();
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      events.publish(
        MessageWarnEvent.make({
          body: "Invalid setting.",
          issues: [{ path: ["setting"], message: "x".repeat(64 * 1024) }],
          timestamp,
        }),
      ),
    );
    expect(delivered).toEqual([]);
    expect(recorded).toEqual([]);
    expect(await Effect.runPromise(collector.omitted)).toBe(1);
  });
  test("a command reports the cap and one coded omission warning past it", async () => {
    // Given: more distinct warnings than one invocation reports
    const collector = makeCommandWarnings();
    const warnings = Array.from({ length: warningLimit + 1 }, (_, index) =>
      uncodedWarning(`warning ${index}`),
    );
    // When
    const { recorded } = await runInvocation(collector, (events) =>
      Effect.forEach(
        warnings,
        (warning) => events.publish(uncodedEvent(warning.message)).pipe(Effect.asVoid),
        { discard: true },
      ),
    );
    // Then
    expect(recorded).toEqual(warnings.slice(0, warningLimit));
    expect(await Effect.runPromise(collector.omitted)).toBe(1);
    expect(collector.ledger.omissionEvent()).toMatchObject({
      _tag: "message.warn",
      code: omissionCode,
      context: { omitted: "1" },
    });
  });

  test("dropped event frames are counted beside the warning bound, never as omitted warnings", async () => {
    // Given: a collector that admitted one warning and lost frames on the way to its reader
    const collector = makeCommandWarnings();
    // When
    const { recorded } = await runInvocation(collector, () => publishCommandWarnings([coded]));
    await Effect.runPromise(collector.noteDroppedEventFrames(3));
    await Effect.runPromise(collector.noteDroppedEventFrames(2));
    // Then: the drop count is a separate fact; it never makes a warning omitted
    expect(await Effect.runPromise(collector.droppedEventFrames)).toBe(5);
    expect(await Effect.runPromise(collector.omitted)).toBe(0);
    expect(recorded).toEqual([coded]);
    expect(collector.ledger.omissionEvent()).toBeUndefined();
  });

  test("a republished capture charges its own dropped warnings to the invocation", async () => {
    // Given: a capture whose own bound drops five of the warnings it evaluated
    const outer = makeCommandWarnings();
    const warnings = Array.from({ length: warningLimit + 5 }, (_, index) => ({
      code: `FIXTURE_${index}`,
      message: `warning ${index}`,
    }));
    // When: the winner is republished with the count its capture dropped
    const { value, delivered, recorded } = await runInvocation(outer, (events) =>
      Effect.gen(function* () {
        const capture = yield* captureCommandWarnings(
          Effect.forEach(
            warnings,
            ({ code, message }) => events.publish(MessageWarnEvent.make({ code, body: message, timestamp })),
            { discard: true },
          ),
        );
        yield* republishCommandWarnings(capture.warnings, { omitted: capture.omitted });
        return capture;
      }),
    );
    // Then: the invocation reports the smaller list and the true total it omitted
    expect(value.warnings).toHaveLength(warningLimit);
    expect(value.omitted).toBe(5);
    expect(delivered).toHaveLength(warningLimit);
    expect(recorded).toEqual(warnings.slice(0, warningLimit));
    const omitted = await Effect.runPromise(outer.omitted);
    expect(omitted).toBe(5);
    expect(await Effect.runPromise(outer.list)).toEqual(warnings.slice(0, warningLimit));
    expect(outer.ledger.omissionEvent()).toMatchObject({
      _tag: "message.warn",
      code: omissionCode,
      context: { omitted: "5" },
    });
  });
});

describe("warning collector source", () => {
  test("a delivered warning carries its instant, whether it was published encoded or decoded", async () => {
    // Given: the same warning published in its wire spelling and as a runtime value
    const collector = makeCommandWarnings();
    const decoded = commandWarningEvent(coded, timestamp);
    const encoded = Schema.encodeSync(MessageWarnEvent)(decoded);
    // When
    const { delivered } = await runInvocation(collector, (events) =>
      Effect.andThen(events.publish(encoded as unknown as LandoEvent), events.publish(decoded)),
    );
    // Then: delivery normalized the wire timestamp to an instant
    expect(delivered).toHaveLength(1);
    expect(DateTime.isDateTime(delivered[0]?.timestamp)).toBe(true);
    expect(delivered[0]?.timestamp).toEqual(timestamp);
  });

  test("a malformed warning publication is refused and admits nothing", async () => {
    // Given: a warning whose context value is not a string
    const collector = makeCommandWarnings();
    const malformed = {
      _tag: "message.warn",
      body: "notice",
      context: { used: 95 },
      timestamp,
    } as unknown as LandoEvent;
    // When / Then: the publication fails as a validated event and never reaches the collector
    await expect(runInvocation(collector, (events) => events.publish(malformed))).rejects.toMatchObject({
      _tag: "EventError",
    });
    expect(await Effect.runPromise(collector.list)).toEqual([]);
  });

  test("an encoded event shape is admitted like a decoded one", async () => {
    // Given: the same warning published once encoded and once decoded
    const collector = makeCommandWarnings();
    const decoded = commandWarningEvent(coded, timestamp);
    const encoded = Schema.encodeSync(MessageWarnEvent)(decoded);
    // When
    const { delivered, recorded } = await runInvocation(collector, (events) =>
      Effect.andThen(events.publish(encoded as unknown as LandoEvent), events.publish(decoded)),
    );
    // Then
    expect(delivered).toHaveLength(1);
    expect(recorded).toEqual([coded]);
  });

  test("a queue seeded by one collector never reserves room for another publisher", async () => {
    // Given: a subscription seeded by the local invocation, with room for one ordinary event
    const local = makeCommandWarnings();
    const foreign = makeCommandWarnings();
    const queued = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventService;
          const queue = yield* events.subscribeQueue;
          // When: detached and other-invocation publishers exhaust the ordinary room
          yield* Effect.forEach(
            [0, 1, 2],
            (index) =>
              events.publish(MessageWarnEvent.make({ code: `FOREIGN_${index}`, body: "foreign", timestamp })),
            { discard: true },
          ).pipe(Effect.provideService(CommandWarnings, undefined));
          yield* events
            .publish(MessageWarnEvent.make({ code: "OTHER_INVOCATION", body: "other", timestamp }))
            .pipe(Effect.provideService(CommandWarnings, foreign));
          // And: the owning invocation reports one warning
          yield* events.publish(MessageWarnEvent.make({ code: "LOCAL", body: "local", timestamp }));
          return [...(yield* Queue.clear(queue))];
        }),
      ).pipe(
        Effect.provide(Events.layerWith(64, {}, 1)),
        Effect.provideService(CommandWarnings, local),
        Effect.provideService(EventSubscriptionSeed, {
          events: () => [],
          owner: local,
        }),
      ),
    );
    // Then: only the ordinary room and the owner's own warning were delivered
    expect(queued.map((event) => (event._tag === "message.warn" ? event.code : event._tag))).toEqual([
      "FOREIGN_0",
      "LOCAL",
    ]);
  });

  test("a seeded subscription keeps its warning room when ordinary events saturate it", async () => {
    // Given: a subscription that starts empty with room for one ordinary event
    const collector = makeCommandWarnings();
    const queued = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventService;
          const queue = yield* events.subscribeQueue;
          // When: ordinary events saturate it and a warning arrives
          for (let index = 0; index < 5; index += 1)
            yield* events.publish({ _tag: "message.info", body: `ordinary ${index}`, timestamp });
          yield* publishCommandWarnings([coded]);
          const repeat = yield* observeCommandWarning(coded.code, publishCommandWarnings([coded]));
          expect(repeat.reported).toBe(true);
          yield* observeCommandWarning(
            coded.code,
            publishCommandWarnings([{ ...coded, context: { service: "cache" } }]),
          );
          return [...(yield* Queue.clear(queue))];
        }),
      ).pipe(
        Effect.provide(Events.layerWith(64, {}, 1)),
        Effect.provideService(CommandWarnings, collector),
        Effect.provideService(EventSubscriptionSeed, {
          events: () => [],
          owner: collector,
        }),
      ),
    );
    // The observer sees a duplicate but only distinct warnings use the subscription's reserve.
    expect(queued).toHaveLength(3);
    expect(queued[0]).toMatchObject({ _tag: "message.info", body: "ordinary 0" });
    expect(queued[1]).toMatchObject({ _tag: "message.warn", code: coded.code, context: { service: "db" } });
    expect(queued[2]).toMatchObject({
      _tag: "message.warn",
      code: coded.code,
      context: { service: "cache" },
    });
  });
});
