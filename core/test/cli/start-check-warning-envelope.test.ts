import { expect, test } from "bun:test";
import { runPostStartScan } from "@lando/engine/operations/post-start-scan";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  CommandResultEnvelope,
  ProviderId,
  ServiceName,
  StartAppResult,
} from "@lando/sdk/schema";
import { EventService, type UrlScannerShape } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

const service = ServiceName.make("web");
const url = "http://localhost:8080/";
const plan: AppPlan = {
  id: AppId.make("check-envelope"),
  name: "check-envelope",
  slug: "check-envelope",
  root: AbsolutePath.make("/fixture"),
  provider: ProviderId.make("test"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  extensions: {},
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
};

const runEnvelope = async (
  scanner: UrlScannerShape,
  urls: ReadonlyArray<{ service: ServiceName; url: string; via?: "publication" | "route" }>,
) => {
  const io = createBufferedRendererIO();
  const command = Effect.gen(function* () {
    const events = yield* EventService;
    const checks = yield* runPostStartScan({ scanner, plan, events, urls });
    return { app: plan.name, servicesStarted: [], checks };
  });
  await runWithRendererHandling(command, {
    runtime: LandoEventService.layerRuntime,
    rendererMode: "json",
    resultFormat: "json",
    command: "app:start",
    resultSchema: StartAppResult,
    io,
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  return Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(io.stdout()));
};

test.each(["expected", "app-error", "service-error", "lando-error"] as const)(
  "%s produces only owner-appropriate JSON warnings",
  async (verdict) => {
    const scanner: UrlScannerShape = {
      id: "fixture",
      scan: (appId) =>
        Effect.succeed({
          appId,
          endpoints: [
            {
              service,
              url,
              verdict,
              reachable: verdict !== "lando-error",
              statusCode: verdict === "app-error" ? 500 : 502,
              detail: "connection refused",
            },
          ],
        }),
    };
    const envelope = await runEnvelope(scanner, [{ service, url }]);
    expect(envelope.ok).toBe(true);
    expect(envelope.warnings).toEqual(
      verdict === "lando-error"
        ? [
            {
              code: "LANDO_URL_UNREACHABLE",
              message: `Lando could not reach ${url}: connection refused`,
              context: { url },
            },
          ]
        : [],
    );
    const result = Schema.decodeUnknownSync(StartAppResult)(envelope.result);
    expect(result.checks?.[0]?.verdict).toBe(verdict);
  },
);

test("a DNS failure carries its cause and DNS advice", async () => {
  // Given a route whose hostname does not resolve.
  const target = "http://app.example.test/";
  const scanner: UrlScannerShape = {
    id: "fixture",
    scan: (appId) =>
      Effect.succeed({
        appId,
        endpoints: [
          {
            service,
            url: target,
            verdict: "lando-error",
            reachable: false,
            cause: "dns",
            detail: "getaddrinfo ENOTFOUND",
          },
        ],
      }),
  };
  // When the start result is rendered as JSON.
  const envelope = await runEnvelope(scanner, [{ service, url: target, via: "route" }]);
  const warningRemediation = envelope.warnings?.[0]?.remediation;
  // Then the warning and the check both report the cause, with matching advice.
  expect(envelope.warnings).toMatchObject([
    {
      code: "LANDO_URL_UNREACHABLE",
      message: expect.stringContaining("ENOTFOUND"),
      remediation: expect.stringMatching(/app[.]example[.]test/u),
      context: { url: target, cause: "dns" },
    },
  ]);
  const result = Schema.decodeUnknownSync(StartAppResult)(envelope.result);
  expect(result.checks?.[0]?.cause).toBe("dns");
  // The check carries the same advice, so a bounded warning list cannot hide it.
  expect(result.checks?.[0]?.next).toBe(warningRemediation);
});
