import { observeTcpListener } from "@lando/container-runtime/listener-observation";
import type { AppPlanBase, StartedService } from "@lando/sdk/schema";
import { EventService, type RuntimeProviderShape, UrlScanner } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { runPostStartScan, startupScanUrls } from "./post-start-scan.ts";
import { refreshLocalBrowserTrust } from "./refresh-local-browser-trust.ts";

export interface ScanAppUrlsInput<E> {
  readonly plan: AppPlanBase;
  readonly provider: Pick<RuntimeProviderShape, "execStream">;
  readonly services: readonly StartedService[];
  /**
   * Narrows the checks before any probe. It receives every check id in plan order and returns the
   * ids to run, or fails with the caller's own error.
   */
  readonly select?: (available: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, E>;
  readonly treeId?: string;
}

/**
 * The one scan entry: builds the targets of the given services, except parked ones, reads listener
 * evidence through the provider, and checks them. Without a `UrlScanner` in context it returns `undefined`.
 */
const scan = Effect.fnUntraced(function* <E>(input: ScanAppUrlsInput<E>, refreshTrust: boolean) {
  const scanner = yield* Effect.serviceOption(UrlScanner);
  if (Option.isNone(scanner) && !refreshTrust) return undefined;
  const { plan, provider } = input;
  const events = yield* EventService;
  // A parked service runs Lando's holding process, so nothing it would serve is listening.
  const services = input.services.filter((service) => service.parked !== true);
  if (Option.isNone(scanner)) {
    yield* refreshLocalBrowserTrust(services, events);
    return undefined;
  }
  const urls = startupScanUrls(plan, services);
  const publishedOrigins = urls.flatMap(({ url, problem }) => {
    const origin = problem === undefined ? URL.parse(url)?.origin : undefined;
    return origin === undefined ? [] : [origin];
  });
  const checks = runPostStartScan({
    scanner: scanner.value,
    plan,
    events,
    urls,
    ...(input.select === undefined ? {} : { select: input.select }),
    publishedOrigins,
    ...(input.treeId === undefined ? {} : { treeId: input.treeId }),
    observeListener: (service) =>
      observeTcpListener(service, (command) =>
        provider.execStream({ app: plan.id, service: service.name, plan }, command),
      ),
  });
  if (!refreshTrust) return yield* checks;
  const [result] = yield* Effect.all([checks, refreshLocalBrowserTrust(services, events)], {
    concurrency: 2,
  });
  return result;
});

/** Read-only scan used by `check`, with or without an explicit subset. */
export const scanSelectedAppUrls = <E>(input: ScanAppUrlsInput<E>) => scan(input, false);

/**
 * Activation checks every target, so no caller error can widen its channel, and may refresh browser
 * trust for local HTTPS.
 */
export const scanAppUrls = (input: Omit<ScanAppUrlsInput<never>, "select">) => scan<never>(input, true);
