import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import * as BunShellRunner from "@lando/engine/services/shell-runner";
import {
  type DownloaderEvents,
  makeDownloaderEvents,
  makeDownloaderService,
} from "@lando/http-client/downloader";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { FileSyncStartError, ShellExecError } from "@lando/sdk/errors";
import { EventService, type LandoEvent, ShellRunner } from "@lando/sdk/services";
import { SECRET_SOUP_FIXTURE } from "@lando/sdk/test";
import { Cause, type Context, Effect, Exit, Layer, Option, Queue, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { bunSelfRun } from "../../src/cli/commands/bun-self-runner.ts";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import { buildHostDnsCheck } from "../../src/cli/commands/doctor-host-dns-check.ts";
import { redactDetails, redactString } from "../../src/cli/redact.ts";
import { withProcess } from "../_support/process-runner.ts";

const patternRedactor = () => createStandaloneRedactor("secrets", { hostEnv: {} });

/**
 * These assertions target each surface's shipped redaction point:
 * ShellRunner and BunSelfRunner redact emitted events through RedactionService.layer;
 * ShellRunner also redacts ShellExecError fields before failing; Downloader
 * redacts lifecycle events at its DownloaderEvents seam; host DNS diagnostics use the CLI
 * redaction helpers; FileSyncEngine errors are redacted only at the CLI
 * formatting boundary, not inside the engine.
 */

const REGISTERED_SECRET = SECRET_SOUP_FIXTURE.registeredSecrets[0] ?? "hunter2longvalue";
const UNREGISTERED_BEARER = "Bearer landoUnregisteredBearerToken";
const VALUE_AND_PATTERN_SOUP = `${SECRET_SOUP_FIXTURE.text} Authorization: ${UNREGISTERED_BEARER}`;
const PATTERN_SOUP = `${SECRET_SOUP_FIXTURE.text.replace("superSecretTokenLongerSuffix", "")} Authorization: ${UNREGISTERED_BEARER}`;
const CANONICAL_SENTINEL = "[redacted]";
const LEGACY_SENTINEL = "[REDACTED]";

const realRedactionLayer = Layer.effect(
  RedactionService,
  Effect.gen(function* () {
    const service = yield* RedactionService;
    yield* service.registerValues(SECRET_SOUP_FIXTURE.registeredSecrets);
    return service;
  }),
).pipe(Layer.provide(RedactionService.layer));
const shellRunnerLive = BunShellRunner.layer(() => {
  throw new TypeError("Interactive shell IO is not used by redaction service tests.");
}).pipe(Layer.provide(BunProcessRunner.layer));

const captureEventLayer = (events: LandoEvent[]) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event) => Effect.sync(() => void events.push(event)),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.unbounded<LandoEvent>(),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    } satisfies Context.Service.Shape<typeof EventService>),
  );

const capturingDownloaderEvents = (): {
  readonly events: DownloaderEvents;
  readonly captured: LandoEvent[];
} => {
  const captured: LandoEvent[] = [];
  const eventService = {
    publish: (event: LandoEvent) => Effect.sync(() => void captured.push(event)),
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<LandoEvent>(),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  } satisfies Context.Service.Shape<typeof EventService>;
  return {
    events: makeDownloaderEvents(
      Option.some(eventService),
      createStandaloneRedactor("secrets", { hostEnv: {} }),
    ),
    captured,
  };
};

const fakeHttpClient = (url: string, payload: string): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    request.url === url
      ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response(payload)))
      : Effect.die(new Error(`unexpected download URL ${request.url}`)),
  );

const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const assertCanonicalRedaction = (serialized: string, rawValues: ReadonlyArray<string>): void => {
  expect(serialized).toContain(CANONICAL_SENTINEL);
  expect(serialized).not.toContain(LEGACY_SENTINEL);
  for (const value of rawValues) {
    expect(serialized).not.toContain(value);
  }
};

const assertFixtureSecretsGone = (serialized: string): void =>
  assertCanonicalRedaction(serialized, [...SECRET_SOUP_FIXTURE.registeredSecrets, UNREGISTERED_BEARER]);

const assertPatternSecretsGone = (serialized: string): void =>
  assertCanonicalRedaction(serialized, [REGISTERED_SECRET, UNREGISTERED_BEARER]);

describe("audited services compose canonical redaction", () => {
  test("ShellRunner redacts shell events and ShellExecError fields through RedactionService.layer", async () => {
    const events: LandoEvent[] = [];
    const cwd = await mkdtemp(join(tmpdir(), `lando-redaction-${REGISTERED_SECRET}-`));
    try {
      const command = [
        `printf %s ${shellSingleQuote(VALUE_AND_PATTERN_SOUP)}`,
        `printf %s ${shellSingleQuote(VALUE_AND_PATTERN_SOUP)} 1>&2`,
        "exit 7",
      ].join("; ");

      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ShellRunner, (shellRunner) =>
          shellRunner.exec(command, {
            cwd,
            env: { BUN_AUTH_TOKEN: REGISTERED_SECRET },
          }),
        ).pipe(
          Effect.provide(Layer.mergeAll(shellRunnerLive, realRedactionLayer, captureEventLayer(events))),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("expected ShellRunner to fail");
      const failure = Cause.findErrorOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (!Option.isSome(failure)) throw new Error("expected ShellExecError failure");
      expect(failure.value).toBeInstanceOf(ShellExecError);
      if (!(failure.value instanceof ShellExecError)) throw failure.value;
      const error = failure.value;

      assertFixtureSecretsGone(JSON.stringify(events));
      assertFixtureSecretsGone(
        JSON.stringify({
          message: error.message,
          command: error.command,
          cwd: error.cwd,
          stdout: error.stdout,
          stderr: error.stderr,
        }),
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("BunSelfRunner redacts published event fields through RedactionService.layer", async () => {
    const events: LandoEvent[] = [];
    const root = await mkdtemp(join(tmpdir(), `lando-bun-redaction-${REGISTERED_SECRET}-`));
    try {
      const cwd = join(root, UNREGISTERED_BEARER);
      await mkdir(cwd);
      await Effect.runPromise(
        bunSelfRun({
          argv: ["install", VALUE_AND_PATTERN_SOUP],
          cwd,
          env: { BUN_AUTH_TOKEN: REGISTERED_SECRET },
          execPath: "/bin/bun",
          callerSubsystem: `caller ${VALUE_AND_PATTERN_SOUP}`,
          verb: `verb ${VALUE_AND_PATTERN_SOUP}`,
        }).pipe(
          withProcess(async () => ({ exitCode: 0 })),
          Effect.provide(Layer.mergeAll(realRedactionLayer, captureEventLayer(events))),
        ),
      );

      expect(events.map((event) => event._tag)).toEqual(["pre-bun-self-exec", "post-bun-self-exec"]);
      assertFixtureSecretsGone(JSON.stringify(events));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Downloader redacts lifecycle events with the canonical secrets profile and request tokens", async () => {
    const url = "https://downloads.example.test/artifact.bin";
    const registeredToken = "download-registered-token-value";
    const callerId = `caller ${PATTERN_SOUP} token=${registeredToken}`;
    const capture = capturingDownloaderEvents();
    const downloader = makeDownloaderService(fakeHttpClient(url, "payload"), capture.events);

    await Effect.runPromise(
      Effect.scoped(
        downloader.download({
          url,
          destination: { kind: "memory" },
          callerId,
          redactionTokens: [registeredToken],
        }),
      ),
    );

    const serialized = JSON.stringify(capture.captured);
    assertPatternSecretsGone(serialized);
    assertCanonicalRedaction(serialized, [registeredToken]);
  });

  test("CLI diagnostics redact host DNS resolver observations", async () => {
    const diagnostic = await Effect.runPromise(
      buildHostDnsCheck(false).pipe(
        Effect.provideService(
          HostDnsResolver,
          HostDnsResolver.of({ lookup: () => Effect.succeed([PATTERN_SOUP]) }),
        ),
      ),
    );
    expect(diagnostic).toMatchObject({
      name: "host-dns",
      status: "warn",
      context: { dnsAddresses: [PATTERN_SOUP] },
    });
    const renderedDetails = JSON.stringify(redactDetails(diagnostic, patternRedactor()));
    const renderedMessage = redactString(String(diagnostic.context.dnsAddresses ?? ""), patternRedactor());

    assertPatternSecretsGone(renderedDetails);
    assertPatternSecretsGone(renderedMessage);
  });

  test("FileSyncEngine errors are redacted at the CLI formatter boundary", () => {
    const error = new FileSyncStartError({
      engineId: "mutagen",
      message: `mutagen failed ${PATTERN_SOUP}`,
      sessionSpec: { alpha: PATTERN_SOUP, env: { BUN_AUTH_TOKEN: REGISTERED_SECRET } },
      remediation: `remove credentials ${PATTERN_SOUP}`,
      cause: new Error(`nested ${PATTERN_SOUP}`),
    });

    const redactedDetails = JSON.stringify(redactDetails(error, patternRedactor()));
    const redactedMessage = redactString(error.message, patternRedactor());

    assertPatternSecretsGone(redactedDetails);
    assertPatternSecretsGone(redactedMessage);
  });
});
