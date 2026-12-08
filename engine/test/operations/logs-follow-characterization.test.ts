import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  CommandStop,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StreamFrameSink,
  type StreamFrameSinkFrame,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, DateTime, Deferred, Effect, Exit, Layer, Stream } from "effect";
import { followLogsForPlan } from "../../src/operations/logs.ts";

const providerId = ProviderId.make("test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-08-21T00:00:00Z"),
  source: "follow-characterization",
  runtime: 4 as const,
};
const plan: AppPlan = {
  id: AppId.make("follow-characterization"),
  name: "Follow App",
  slug: "follow-app",
  root: AbsolutePath.make("/tmp/lando-follow-characterization"),
  provider: providerId,
  services: Object.fromEntries(
    ["web", "database"].map((id) => {
      const name = ServiceName.make(id);
      return [
        name,
        {
          name,
          type: "node",
          provider: providerId,
          artifact: { kind: "ref", ref: "node:22-alpine" },
          command: [],
          environment: {},
          mounts: [],
          endpoints: [],
          routes: [],
          dependsOn: [],
          hostAliases: [],
          metadata,
          extensions: {},
        },
      ];
    }),
  ),
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

describe("log-follow completion", () => {
  test("follow without a sink collects line metadata until abort and releases the stream", async () => {
    // Given: a provider that stays open after its first line.
    const controller = new AbortController();
    const timestamp = new Date("2026-08-21T00:00:00Z");
    let released = false;
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      logs: (target) =>
        Stream.concat(
          Stream.make({ service: target.service, stream: "stderr" as const, line: "ready", timestamp }),
          Stream.fromEffect(
            Effect.yieldNow.pipe(
              Effect.andThen(Effect.sync(() => controller.abort())),
              Effect.andThen(Effect.never),
            ),
          ),
        ).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              released = true;
            }),
          ),
        ),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
    });
    // When: follow runs without a renderer sink.
    const result = await Effect.runPromise(
      followLogsForPlan(
        {
          ...plan,
          services: Object.fromEntries(Object.entries(plan.services).filter(([name]) => name === "web")),
        },
        { signal: controller.signal },
      ).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
    );
    // Then: the terminal result retains the consumed line and cleanup completes.
    expect(result).toEqual({
      app: "Follow App",
      lines: [{ service: "web", stream: "stderr", line: "ready", timestamp: timestamp.getTime() }],
    });
    expect(released).toBe(true);
  });

  const webOnly: AppPlan = {
    ...plan,
    services: Object.fromEntries(Object.entries(plan.services).filter(([name]) => name === "web")),
  };
  // Follows `webOnly` with a live sink; `stop` receives an effect that completes once the sink
  // has delivered the first line.
  const followUntilStopped = (
    provider: RuntimeProviderShape,
    stop: (afterFirstLine: Effect.Effect<void>) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const delivered = yield* Deferred.make<void>();
      const frames: StreamFrameSinkFrame[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      });
      const exit = yield* Effect.exit(
        followLogsForPlan(webOnly).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provideService(
            StreamFrameSink,
            StreamFrameSink.of({
              emit: (frame) =>
                Effect.sync(() => frames.push(frame)).pipe(
                  Effect.andThen(Deferred.succeed(delivered, undefined)),
                ),
            }),
          ),
          Effect.provideService(CommandStop, { requested: stop(Deferred.await(delivered)) }),
        ),
      );
      return { exit, frames };
    });
  const openAfterOneLine = (streams: { opened: number; released: number }, release = Effect.void) =>
    ({
      ...TestRuntimeProvider,
      logs: (target) =>
        Stream.unwrap(
          Effect.sync(() => {
            streams.opened++;
            return Stream.concat(
              Stream.make({ service: target.service, stream: "stdout" as const, line: "ready" }),
              Stream.never,
            ).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  streams.released++;
                }).pipe(Effect.andThen(release)),
              ),
            );
          }),
        ),
    }) satisfies RuntimeProviderShape;

  test("a requested command stop ends the follow with its normal result", async () => {
    // Given: a follower whose provider stays open after one line.
    const streams = { opened: 0, released: 0 };
    // When: the host requests a stop after that line is delivered.
    const observed = await Effect.runPromise(
      followUntilStopped(openAfterOneLine(streams), (afterFirstLine) => afterFirstLine),
    );
    // Then: the follow returns its normal result and has released the provider stream.
    expect(observed.exit).toEqual(Exit.succeed({ app: "Follow App" }));
    expect(observed.frames).toEqual([{ kind: "record", _tag: "stdout", chunk: "ready", service: "web" }]);
    expect(streams).toEqual({ opened: 1, released: 1 });
  });

  test("a stop requested before the follow starts returns at once without leaving a stream open", async () => {
    const streams = { opened: 0, released: 0 };
    const observed = await Effect.runPromise(
      followUntilStopped(openAfterOneLine(streams), () => Effect.void),
    );
    expect(observed.exit).toEqual(Exit.succeed({ app: "Follow App" }));
    expect(streams.released).toBe(streams.opened);
  });

  test("a stop does not hide a provider stream that fails while it is released", async () => {
    // Given: a provider whose log stream fails while it is released.
    const streams = { opened: 0, released: 0 };
    const failure = new Error("log stream release failed");
    // When: a stop ends the follow.
    const observed = await Effect.runPromise(
      followUntilStopped(openAfterOneLine(streams, Effect.die(failure)), (afterFirstLine) => afterFirstLine),
    );
    // Then: the follow reports the failed release instead of a normal result.
    expect(streams).toEqual({ opened: 1, released: 1 });
    expect(Exit.isFailure(observed.exit) && Cause.squash(observed.exit.cause)).toBe(failure);
  });

  const collectFrames = async (
    provider: RuntimeProviderShape,
    options: Parameters<typeof followLogsForPlan>[1],
  ): Promise<ReadonlyArray<StreamFrameSinkFrame>> => {
    const frames: StreamFrameSinkFrame[] = [];
    const layer = Layer.merge(
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(
        StreamFrameSink,
        StreamFrameSink.of({ emit: (frame) => Effect.sync(() => void frames.push(frame)) }),
      ),
    );
    await Effect.runPromise(followLogsForPlan(plan, options).pipe(Effect.provide(layer)));
    return frames;
  };

  test("follow streams only the requested services", async () => {
    // Given a provider that answers for any service it is asked about.
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      logs: (target) =>
        Stream.make({ service: target.service, stream: "stdout" as const, line: `${target.service} ready` }),
    };

    // When one of the plan's two services is followed.
    const frames = await collectFrames(provider, { services: [ServiceName.make("database")] });

    // Then the other service contributes no frame.
    expect(frames).toEqual([
      { kind: "record", _tag: "stdout", chunk: "database ready", service: "database" },
    ]);
  });

  test("follow sends a line's timestamp to the sink only when timestamps are requested", async () => {
    // Given one line the provider stamped and one it did not.
    const timestamp = new Date("2026-08-21T00:00:00.250Z");
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      logs: (target) =>
        Stream.make(
          { service: target.service, stream: "stdout" as const, line: "stamped", timestamp },
          { service: target.service, stream: "stdout" as const, line: "bare" },
        ),
    };
    const services = [ServiceName.make("web")];

    // When the service is followed with and without timestamps.
    const requested = await collectFrames(provider, { services, timestamps: true });
    const unrequested = await collectFrames(provider, { services });

    // Then only the stamped line of the requesting follow carries one.
    expect(requested).toEqual([
      { kind: "record", _tag: "stdout", chunk: "stamped", service: "web", timestamp: timestamp.getTime() },
      { kind: "record", _tag: "stdout", chunk: "bare", service: "web" },
    ]);
    expect(unrequested).toEqual([
      { kind: "record", _tag: "stdout", chunk: "stamped", service: "web" },
      { kind: "record", _tag: "stdout", chunk: "bare", service: "web" },
    ]);
  });

  for (const mode of ["finite", "empty", "abort"] as const) {
    test(`${mode} streams finish and release every provider stream`, async () => {
      const frames: StreamFrameSinkFrame[] = [];
      const released: string[] = [];
      const controller = new AbortController();
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        logs: (target, options) => {
          expect(options.follow).toBe(true);
          expect(target.plan).toBe(plan);
          const chunk = {
            service: target.service,
            stream: "stdout" as const,
            line: `${target.service} ready`,
          };
          const stream =
            mode === "empty"
              ? Stream.empty
              : mode === "abort"
                ? Stream.concat(Stream.make(chunk), Stream.fromEffect(Effect.never))
                : Stream.make(chunk);
          return stream.pipe(
            Stream.ensuring(
              Effect.sync(() => {
                released.push(String(target.service));
              }),
            ),
          );
        },
      };
      const layer = Layer.merge(
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            list: Effect.succeed([providerId]),
            select: () => Effect.succeed(provider),
          }),
        ),
        Layer.succeed(
          StreamFrameSink,
          StreamFrameSink.of({
            emit: (frame) =>
              Effect.sync(() => {
                frames.push(frame);
                if (mode === "abort" && frames.length === 2) controller.abort();
              }),
          }),
        ),
      );

      const result = await Effect.runPromise(
        followLogsForPlan(plan, { signal: controller.signal }).pipe(Effect.provide(layer)),
      );

      expect(result).toEqual({ app: "Follow App" });
      expect(released.sort()).toEqual(["database", "web"]);
      expect(frames.sort((a, b) => (a.service ?? "").localeCompare(b.service ?? ""))).toEqual(
        mode === "empty"
          ? []
          : [
              { kind: "record", _tag: "stdout", chunk: "database ready", service: "database" },
              { kind: "record", _tag: "stdout", chunk: "web ready", service: "web" },
            ],
      );
    });
  }
});
