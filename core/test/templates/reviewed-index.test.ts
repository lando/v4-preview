import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { makeJsonRenderer, makePlainRenderer } from "@lando/renderer/runtime";
import { InteractionService, OnlineAcquisition, Renderer } from "@lando/sdk/services";
import { CurrentTaskDetail } from "@lando/sdk/task-progress";
import { layerAt } from "@lando/state-store";
import { Deferred, Effect, Fiber, Layer, Queue } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { createSpec, listSpec } from "../../src/cli/command-specs/templates.ts";
import { acquire as acquireLocated, locate } from "../../src/cli/templates/pipeline.ts";
import { loadReviewedIndex } from "../../src/cli/templates/reviewed-index.ts";
import { acquireTemplate, locateTemplate } from "../../src/cli/templates/source.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";

const entry = (name: string) => ({
  name,
  kind: "template",
  summary: `Reviewed ${name}`,
  locator: { kind: "git", url: "https://example.invalid/reviewed.git", commit: "a".repeat(40) },
  runnableDigest: "b".repeat(64),
});
const reviewed = JSON.stringify({
  schemaVersion: 1,
  entries: [entry("static-site"), entry("hugo"), { ...entry("team-recipe"), kind: "recipe" }],
});
const indexUrl = "https://index.invalid/index.json";

const respond = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response(reviewed))),
);
const refuse = HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request")));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lando-reviewed-index-"));
  const env = {
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
  };
  const { roots } = makeLandoPaths({
    userConfRoot: env.LANDO_USER_CONF_ROOT,
    userCacheRoot: env.LANDO_USER_CACHE_ROOT,
    userDataRoot: env.LANDO_USER_DATA_ROOT,
  });
  const withClient = (client: HttpClient.HttpClient) => {
    const invocation = { cwd: root, env, io: createBufferedRendererIO(), setExitCode: () => undefined };
    // A command spec erases its requirements, so the test vouches for the services these effects use.
    const services = Layer.mergeAll(
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.succeed(CliInvocation, invocation),
      layerAt(roots),
    ) as Layer.Layer<unknown>;
    return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(services));
  };
  return {
    root,
    env,
    cacheFile: join(env.LANDO_USER_CACHE_ROOT, "source-index.json"),
    withClient,
    cache: () => Effect.runPromise(withClient(respond)(loadReviewedIndex(undefined, () => false))),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

const list = (...argv: string[]) =>
  Effect.asVoid(listSpec.run(compiledCommandInputFromArgv("meta:templates:list", argv)));
const acquire = (name: string) =>
  Effect.asVoid(
    acquireTemplate(
      { kind: "index", name },
      { cwd: tmpdir(), home: tmpdir(), indexUrl: undefined, caller: "native-cli" },
    ),
  ).pipe(Effect.scoped);

test.each([
  { name: "a list that can show bundled templates", run: list(), seconds: 3 },
  { name: "a cached index that has the template", run: acquire("static-site"), cached: true, seconds: 3 },
  { name: "a cached index that lacks the template", run: acquire("newer"), cached: true, seconds: 15 },
  { name: "nothing to fall back on", run: acquire("static-site"), seconds: 15 },
  { name: "a list of an index the user named", run: list("--index-url", indexUrl), seconds: 15 },
])("waits $seconds seconds for a silent server with $name", async ({ run, seconds, cached = false }) => {
  await using site = await fixture();
  if (cached) await site.cache();
  await Effect.runPromise(
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const abandoned = yield* Deferred.make<void>();
      const silent = HttpClient.make(() =>
        Deferred.succeed(requested, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)),
        ),
      );
      const fiber = yield* Effect.forkChild(
        Effect.exit(site.withClient(silent)<void, unknown, unknown>(run)),
      );
      yield* Deferred.await(requested);
      yield* TestClock.adjust(seconds * 1000 - 1);
      expect(yield* Deferred.isDone(abandoned)).toBe(false);
      yield* TestClock.adjust(1);
      yield* Deferred.await(abandoned);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test("an unsupported index version neither serves nor overwrites a valid cached index", async () => {
  await using site = await fixture();
  await site.cache();
  const before = await Bun.file(site.cacheFile).bytes();
  const unsupported = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ schemaVersion: 2, entries: [] }))),
  );
  const loading = site.withClient(unsupported)(loadReviewedIndex(undefined, () => true));
  const error = await Effect.runPromise(Effect.flip(loading));
  expect(error).toMatchObject({ _tag: "SourceIndexDecodeError", kind: "invalid-index" });
  expect(await Bun.file(site.cacheFile).bytes()).toEqual(before);
});

test("a temporary server error uses the cached index and otherwise reports the status", async () => {
  await using site = await fixture();
  const overloaded = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("busy", { status: 503 }))),
  );
  const loading = site.withClient(overloaded)(loadReviewedIndex(undefined, () => false));
  const error = await Effect.runPromise(Effect.flip(loading));
  expect(error).toMatchObject({ kind: "index-unavailable", reason: "http-status" });
  expect(error.message).toContain("HTTP 503");
  await site.cache();
  const { index } = await Effect.runPromise(loading);
  expect(index.lookup("static-site").status).toBe("found");
});

test("retries HTTP 429 honoring Retry-After under OnlineAcquisition when no fallback exists", async () => {
  await using site = await fixture();
  let calls = 0;
  const notices = Effect.runSync(Queue.unbounded<string>());
  const rateLimitedThenOk = HttpClient.make((request) =>
    Effect.sync(() => {
      calls += 1;
      if (calls === 1) {
        return HttpClientResponse.fromWeb(
          request,
          new Response("rate limited", { status: 429, headers: { "retry-after": "5" } }),
        );
      }
      return HttpClientResponse.fromWeb(request, new Response(reviewed));
    }),
  );

  let callsBeforeWait = -1;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        site
          .withClient(rateLimitedThenOk)(loadReviewedIndex(undefined, () => false))
          .pipe(
            Effect.provideService(OnlineAcquisition, true),
            Effect.provideService(CurrentTaskDetail, (detail) =>
              Queue.offer(notices, detail).pipe(Effect.asVoid),
            ),
          ),
      );
      const notice = yield* Queue.take(notices);
      expect(notice).toBe("Waiting 5 seconds before retrying reviewed template index (attempt 2 of 3).");
      yield* TestClock.adjust("4 seconds");
      callsBeforeWait = calls;
      yield* TestClock.adjust("1 second");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(callsBeforeWait).toBe(1);
  expect(calls).toBe(2);
  expect(result.index.lookup("static-site").status).toBe("found");
});

test("fails fast with retryAfterMs when Retry-After exceeds the 15 s index deadline, and skips retry when a fallback exists", async () => {
  await using site = await fixture();
  let overDeadlineCalls = 0;
  const overDeadline = HttpClient.make((request) =>
    Effect.sync(() => {
      overDeadlineCalls += 1;
      return HttpClientResponse.fromWeb(
        request,
        new Response("rate limited", { status: 429, headers: { "retry-after": "20" } }),
      );
    }),
  );

  const error = await Effect.runPromise(
    Effect.flip(
      site
        .withClient(overDeadline)(loadReviewedIndex(undefined, () => false))
        .pipe(Effect.provideService(OnlineAcquisition, true)),
    ).pipe(Effect.provide(TestClock.layer())),
  );
  expect(overDeadlineCalls).toBe(1);
  expect(error).toMatchObject({
    _tag: "TemplateSourceError",
    kind: "index-unavailable",
    reason: "http-status",
    retryAfterMs: 20_000,
    remediation: "The origin asked Lando to wait 20 seconds before retrying; wait at least that long.",
  });

  await site.cache();
  let fallbackCalls = 0;
  const shortRetryAfter = HttpClient.make((request) =>
    Effect.sync(() => {
      fallbackCalls += 1;
      return HttpClientResponse.fromWeb(
        request,
        new Response("rate limited", { status: 429, headers: { "retry-after": "5" } }),
      );
    }),
  );
  const fallbackResult = await Effect.runPromise(
    site
      .withClient(shortRetryAfter)(loadReviewedIndex(undefined, () => true))
      .pipe(Effect.provideService(OnlineAcquisition, true), Effect.provide(TestClock.layer())),
  );
  expect(fallbackCalls).toBe(1);
  expect(fallbackResult.index.lookup("static-site").status).toBe("found");
  expect(fallbackResult.staleBecause).toMatchObject({
    _tag: "TemplateSourceError",
    retryAfterMs: 5_000,
  });
});

test.each([
  { name: "HUGO", suggests: "Did you mean hugo or index:hugo?" },
  { name: "Static_Site", suggests: "Did you mean index:static-site?" },
  { name: "wordpress", suggests: "`lando init --recipe=wordpress`" },
  { name: "team-recipe", suggests: undefined },
  { name: "café", suggests: undefined },
])("an unknown template named $name gets a working suggestion from the disk", async ({ name, suggests }) => {
  await using site = await fixture();
  await site.cache();
  const error = await Effect.runPromise(
    Effect.flip(site.withClient(refuse)(locateTemplate(name, undefined))),
  );
  expect(error).toMatchObject({ _tag: "TemplateSourceError", kind: "unknown-template" });
  expect(error.message).toContain(`"${name}"`);
  expect(error.remediation).toContain("`lando templates`");
  if (suggests === undefined) expect(error.remediation).not.toContain("Did you mean");
  else expect(error.remediation).toContain(suggests);
});

test("an unusable cached index only drops its suggestions", async () => {
  await using site = await fixture();
  await site.cache();
  await writeFile(site.cacheFile, "not a cache");
  const locate = (name: string, url?: string) =>
    Effect.runPromise(Effect.flip(site.withClient(refuse)(locateTemplate(name, url))));
  for (const error of [await locate("hugoo"), await locate("hugoo", "http://not-https.invalid/")]) {
    expect(error.kind).toBe("unknown-template");
    expect(error.remediation).toContain("Did you mean hugo?");
  }
});

test.each([
  { caller: "native-cli", name: "slow" },
  { caller: "native-cli", name: "picker" },
  { caller: "native-cli", name: "fast failure" },
  { caller: "native-cli", name: "interrupted" },
  { caller: "native-cli", name: "piped" },
  { caller: "native-cli", name: "JSON renderer" },
  { caller: "native-cli", name: "machine format" },
  { caller: "mcp", name: "MCP" },
  { caller: "embedded", name: "embedded" },
] as const)("reviewed template acquisition progress for $name", async ({ caller, name }) => {
  await using site = await fixture();
  const io = createBufferedRendererIO({ isTTY: name !== "piped" });
  const renderer = name === "JSON renderer" ? makeJsonRenderer(io) : makePlainRenderer(io);
  await Effect.runPromise(
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      let picked = false;
      const silent = HttpClient.make((request) => {
        if (name === "picker" && !picked)
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(reviewed)));
        return Deferred.succeed(requested, undefined).pipe(
          Effect.andThen(
            name === "fast failure"
              ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })))
              : Effect.never,
          ),
        );
      });
      const run = Effect.gen(function* () {
        if (caller === "native-cli") {
          const args = name === "picker" ? ["--describe"] : ["index:static-site", "--describe"];
          const input = compiledCommandInputFromArgv("apps:create", [...args, "--index-url", indexUrl], {
            resultFormat: name === "machine format" ? "json" : "text",
          });
          return yield* createSpec.run(input);
        }
        const located = yield* locate({
          ref: "index:static-site",
          operation: "describe",
          commandId: "meta:templates:describe",
          caller,
          indexUrl,
        });
        return yield* acquireLocated(located, {
          cwd: site.root,
          home: site.root,
          describing: true,
          humanOutput: true,
        });
      }).pipe(
        Effect.scoped,
        Effect.provideService(InteractionService, {
          ...makeInteractionService(),
          isInteractive: Effect.succeed(true),
          select: (spec) =>
            Effect.sync(() => {
              const choice = spec.choices
                .map((item) => (typeof item === "object" ? item.value : item))
                .find((value) => value === "index:static-site");
              if (choice === undefined) throw new Error("missing reviewed template");
              picked = true;
              return choice;
            }),
        }),
        Effect.provideService(Renderer, renderer),
        Effect.provideService(CliInvocation, {
          cwd: site.root,
          env: site.env,
          io,
          setExitCode: () => undefined,
        }),
      );
      const fiber = yield* Effect.forkChild(site.withClient(silent)(run));
      yield* Deferred.await(requested);
      if (name === "fast failure") expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
      yield* TestClock.adjust(999);
      expect(io.stderr()).toBe("");
      if (name === "interrupted") yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(1);
      const lines = io.stderrLines();
      if (name === "slow" || name === "picker") {
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("Fetching reviewed template index:static-site...");
        expect(io.stderr()).not.toContain("index.invalid");
        expect(io.stderr()).not.toContain("example.invalid");
      } else expect(lines).toEqual([]);
      yield* TestClock.adjust(2000);
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(2000);
      expect(io.stderrLines()).toEqual(lines);
      expect(io.stdout()).toBe("");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
