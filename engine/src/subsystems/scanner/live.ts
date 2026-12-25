import { type EndpointRef, type ServicePlan, isWildcardHostname } from "@lando/sdk/schema";
import { UrlScanner, type UrlScannerShape } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { endpointScanPolicy } from "../../services/endpoint-scan.ts";
import { resolveScanRedactor } from "./redactor.ts";
import {
  SCANNER_ID,
  type UrlScanConfig,
  type UrlScannerDeps,
  defaultUrlScanConfig,
  scanConfigFromPlan,
  scanTarget,
} from "./scan-target.ts";

export type { UrlScanConfig, UrlScannerDeps } from "./scan-target.ts";

export const makeUrlScanner = (
  deps: UrlScannerDeps,
  overrides: Partial<UrlScanConfig> = {},
): UrlScannerShape => {
  const config: UrlScanConfig = { ...defaultUrlScanConfig, ...overrides };
  const resolveConfig = (
    service: ServicePlan | undefined,
    endpoint: EndpointRef | undefined,
  ): UrlScanConfig => {
    const resolved = service?.scanner === undefined ? config : scanConfigFromPlan(service.scanner, config);
    return { ...resolved, okCodes: endpointScanPolicy(service, endpoint)?.okCodes ?? resolved.okCodes };
  };
  return UrlScanner.of({
    id: SCANNER_ID,
    scan: Effect.fn("UrlScanner.scan")(function* (appId, options) {
      const redactor = yield* resolveScanRedactor;
      const { publishedOrigins } = options;
      const candidates = options.urls.flatMap((target) => {
        const parsed = URL.parse(target.url);
        if (
          parsed !== null &&
          ((parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            isWildcardHostname(parsed.hostname))
        )
          return [];
        const service = options.plan?.services[target.service];
        const resolved = resolveConfig(service, target.endpoint);
        return resolved.enabled ? [{ target, config: resolved, service }] : [];
      });
      const targets = [
        ...new Map(
          candidates.map((entry) => [`${entry.target.service}/${entry.target.url}`, entry]),
        ).values(),
      ];
      const scanDeps = {
        ...deps,
        ...(options.onAttempt === undefined ? {} : { onAttempt: options.onAttempt }),
      };
      const scanned = yield* Effect.forEach(
        targets,
        ({ target, config, service }) => {
          const authority = service?.listenerAuthority;
          const idlePort =
            authority?.owner === "application" &&
            authority.keepAlive === true &&
            target.endpoint?.transport === "tcp" &&
            target.endpoint.port === authority.port
              ? authority.port
              : undefined;
          return scanTarget(scanDeps, config, redactor, {
            service: target.service,
            url: target.url,
            ...(publishedOrigins === undefined ? {} : { publishedOrigins }),
            ...(idlePort === undefined ? {} : { idlePort }),
          });
        },
        { concurrency: 4 },
      );
      return { appId, endpoints: scanned };
    }),
  });
};

export const layer: Layer.Layer<UrlScanner, never, HttpClient.HttpClient> = Layer.effect(
  UrlScanner,
  Effect.gen(function* () {
    return makeUrlScanner({ http: yield* HttpClient.HttpClient });
  }),
);
