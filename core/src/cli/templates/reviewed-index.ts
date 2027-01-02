import {
  SOURCE_INDEX_MAX_BYTES,
  type SourceIndex,
  decodeSourceIndex,
} from "@lando/engine/templates/source-index";
import { failureObservation } from "@lando/http-client/downloader-failure";
import {
  ONLINE_ACQUISITION_MAX_ATTEMPTS,
  fitsRetryAfterBudget,
  formatRetryAfterWait,
  onlineAcquisitionRetryPolicy,
  publishRetryDetail,
  retryAfterMsFor,
  retryAfterRemediation,
  soleFailError,
} from "@lando/http-client/downloader-retry-after";
import { isTransientDownloadFailure, isTransientHttpStatus } from "@lando/http-client/downloader-transient";
import { RequestPolicy } from "@lando/http-client/live";
import { CaPemLoadError, NetworkTrustResolutionError } from "@lando/http-client/network-trust";
import { transportFailure, trustRemediation } from "@lando/http-client/transport-failure";
import { acquireColdConfig } from "@lando/paths";
import { coldSettings } from "@lando/paths/config-sources";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { type DownloadFetchError, HttpTrustError, TemplateSourceError } from "@lando/sdk/errors";
import { ProbeTimeoutError, runProbeDetailed } from "@lando/sdk/probe";
import { OnlineAcquisition, StateStore } from "@lando/sdk/services";
import { Clock, Duration, Effect, Exit, Option, Result, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { CliInvocation } from "../../runtime/invocation-context";

const DEFAULT_SOURCE_INDEX_URL = "https://raw.githubusercontent.com/lando/v4-preview/main/source-index.json";
const FETCH_SECONDS = { required: 15, fallback: 3 } as const;

const IndexCache = Schema.NullOr(
  Schema.Struct({ urlHash: Schema.String, fetchedAt: Schema.Number, document: Schema.String }),
);

const indexFailure = (
  kind: TemplateSourceError["kind"],
  message: string,
  remediation = "Check the reviewed source index URL and retry.",
) => new TemplateSourceError({ kind, message, remediation });

/**
 * `index-unavailable` means Lando could not get the index right now, so a cached copy may stand in.
 * `index-response` means the server answered with something that is not the index.
 */
const fetchIndexFailure = (
  {
    reason = "transport",
    status,
    trustCause,
    retryAfterMs,
  }: Pick<DownloadFetchError, "reason" | "status" | "trustCause" | "retryAfterMs">,
  observation = failureObservation({ reason, status, trustCause, retryAfterMs }),
  remediation = trustCause !== undefined
    ? trustRemediation(trustCause)
    : retryAfterMs !== undefined && retryAfterMs > 0
      ? retryAfterRemediation(retryAfterMs)
      : "Check the reviewed source index URL, network, or proxy settings and retry.",
) =>
  new TemplateSourceError({
    kind: reason === "http-status" && !isTransientHttpStatus(status) ? "index-response" : "index-unavailable",
    message: `Could not download the reviewed template index: ${observation}.`,
    remediation,
    reason,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

const indexTransportFailure = (cause: unknown) => {
  const { reason, trustKind } = transportFailure(cause);
  const category = { reason, trustCause: trustKind };
  if (Schema.is(HttpTrustError)(cause)) {
    if (cause.cause instanceof NetworkTrustResolutionError)
      return fetchIndexFailure(category, cause.cause.message.replace(/\.$/u, ""), cause.cause.remediation);
    if (cause.cause instanceof CaPemLoadError)
      return fetchIndexFailure(
        category,
        "a configured CA certificate could not be loaded",
        "Check that tls.ca.certs or LANDO_TLS_CA_CERTS names readable PEM certificate files.",
      );
  }
  return fetchIndexFailure(category);
};

const isTransientIndexFailure = (error: TemplateSourceError): boolean =>
  error.kind === "index-unavailable" &&
  (error.reason === "http-status" || isTransientDownloadFailure({ reason: error.reason }));

const fetchIndexOnce = Effect.fnUntraced(function* (url: string) {
  return yield* Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client
      .get(url, { headers: { accept: "application/json" } })
      // The overall deadline below governs; no ambient stall override.
      .pipe(
        Effect.provideService(RequestPolicy, {
          redirect: "manual",
          headersTimeoutMs: false,
          bodyIdleTimeoutMs: false,
        }),
      );
    if (response.status !== 200) {
      const retryAfterMs = retryAfterMsFor(response.status, response.headers, yield* Clock.currentTimeMillis);
      return yield* fetchIndexFailure({
        reason: "http-status",
        status: response.status,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }

    let bytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const chunks = yield* response.stream.pipe(
      Stream.mapEffect((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > SOURCE_INDEX_MAX_BYTES)
          return Effect.fail(indexFailure("index-size", "The reviewed source index exceeds 1 MiB."));
        return Effect.try({
          try: () => decoder.decode(chunk, { stream: true }),
          catch: () => indexFailure("index-encoding", "The reviewed source index must be UTF-8."),
        });
      }),
      Stream.runCollect,
    );
    const tail = yield* Effect.try({
      try: () => decoder.decode(),
      catch: () => indexFailure("index-encoding", "The reviewed source index must be UTF-8."),
    });
    return chunks.join("") + tail;
  }).pipe(
    Effect.scoped,
    mapFailures((error) =>
      error._tag === "TemplateSourceError"
        ? error
        : indexTransportFailure("cause" in error.reason ? error.reason.cause : undefined),
    ),
  );
});

const fetchIndex = Effect.fnUntraced(function* (url: string, seconds: number, retry: boolean) {
  if (!retry) {
    return yield* fetchIndexOnce(url).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(seconds),
        orElse: () =>
          Effect.fail(
            fetchIndexFailure({ reason: "timeout" }, `the download timed out after ${seconds} seconds`),
          ),
      }),
    );
  }
  let attempt = 0;
  let retryAfterSpentMs = 0;
  const once = Effect.gen(function* () {
    attempt += 1;
    const exit = yield* Effect.exit(fetchIndexOnce(url));
    const failure = soleFailError(exit);
    const retryable =
      failure !== undefined &&
      attempt < ONLINE_ACQUISITION_MAX_ATTEMPTS &&
      isTransientIndexFailure(failure) &&
      fitsRetryAfterBudget(failure.retryAfterMs, retryAfterSpentMs);
    return { exit, retryable, failure };
  });
  const probe = yield* runProbeDetailed(
    {
      id: "reviewed-source-index",
      policy: onlineAcquisitionRetryPolicy(true, seconds * 1_000),
      classify: (value) => (value.retryable ? "red" : "green"),
      requestedDelay: ({ value }) =>
        value.retryable && value.failure?.retryAfterMs !== undefined
          ? Duration.millis(value.failure.retryAfterMs)
          : undefined,
      beforeRetry: ({ value }, info) => {
        const retryAfterMs = value.failure?.retryAfterMs;
        if (retryAfterMs !== undefined && retryAfterMs > 0) retryAfterSpentMs += retryAfterMs;
        const waitMs = info.delayMs > info.policyDelayMs ? info.delayMs : undefined;
        return publishRetryDetail(
          waitMs === undefined
            ? `Retrying reviewed template index (attempt ${info.nextAttempt} of ${info.maxAttempts}).`
            : `Waiting ${formatRetryAfterWait(waitMs)} before retrying reviewed template index (attempt ${info.nextAttempt} of ${info.maxAttempts}).`,
        );
      },
    },
    once,
  );
  if (probe.result.lastError instanceof ProbeTimeoutError)
    return yield* fetchIndexFailure({ reason: "timeout" }, `the download timed out after ${seconds} seconds`);
  const exit = probe.last?.value.exit;
  if (exit === undefined) return yield* Effect.die("internal: no index fetch attempt ran");
  if (Exit.isSuccess(exit)) return exit.value;
  return yield* Effect.failCause(exit.cause);
});

const parseIndexUrl = Effect.fnUntraced(function* (requested: unknown, setting: string) {
  const parsed = typeof requested === "string" ? URL.parse(requested) : null;
  if (
    typeof requested !== "string" ||
    !requested.startsWith("https://") ||
    /[\s\p{Cc}\p{Cf}\\@?#]/u.test(requested) ||
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password
  )
    return yield* indexFailure(
      "index-url",
      "The source index URL must use credential-free HTTPS.",
      `Set ${setting} to an https:// URL without credentials, a query, or a fragment.`,
    );
  return parsed.href;
});

const resolveIndexUrl = Effect.fnUntraced(function* (override: string | undefined) {
  if (override === undefined) {
    const invocation = yield* CliInvocation;
    const unreadable = () =>
      indexFailure(
        "index-config",
        "Could not read the global source index setting.",
        "Fix the global Lando config file, then retry.",
      );
    const setting = yield* Effect.try({
      try: () =>
        coldSettings(
          acquireColdConfig(invocation).layers.filter(
            ({ layer }) => layer === "config-file" || layer === "config-drop-in",
          ),
        )(["sources", "indexUrl"]),
      catch: unreadable,
    });
    if (setting._tag === "unreadable") return yield* unreadable();
    if (setting._tag !== "known" || setting.value === undefined) return DEFAULT_SOURCE_INDEX_URL;
    return yield* parseIndexUrl(setting.value, "sources.indexUrl in the global config");
  }
  return yield* parseIndexUrl(override, "--index-url");
});

/** Open the cached copy for one index URL. A copy that cannot be read or decoded counts as absent. */
const openIndexCache = Effect.fnUntraced(function* (url: string) {
  const store = yield* StateStore;
  const urlHash = sha256Hex(url);
  const bucket = yield* store
    .open({
      root: "userCache",
      key: url === DEFAULT_SOURCE_INDEX_URL ? "source-index.json" : `source-index-${urlHash}.json`,
      schema: IndexCache,
      version: 1,
      default: null,
      lock: "advisory",
      onCorrupt: "discard",
    })
    .pipe(Effect.option);
  const read = Effect.gen(function* () {
    if (Option.isNone(bucket)) return undefined;
    const stored = yield* bucket.value.get;
    if (stored?.urlHash !== urlHash) return undefined;
    return { document: stored.document, index: yield* decodeSourceIndex(stored.document) };
  }).pipe(Effect.orElseSucceed(() => undefined));
  const write = Effect.fnUntraced(function* (document: string) {
    if (Option.isNone(bucket)) return;
    yield* bucket.value
      .set({ urlHash, fetchedAt: yield* Clock.currentTimeMillis, document })
      .pipe(Effect.ignore);
  });
  return { read, write };
});

/**
 * Fetch the reviewed index, or use its cached copy when the index is unavailable right now.
 * `staleBecause` is the fetch failure behind a cached copy, which may lack newer entries.
 * `hasFallback` says whether the caller can answer from that copy, or from none, which shortens the wait.
 */
export const loadReviewedIndex = Effect.fn("Template.loadReviewedIndex")(function* (
  override: string | undefined,
  hasFallback: (cached: SourceIndex | undefined) => boolean,
) {
  const url = yield* resolveIndexUrl(override);
  const cache = yield* openIndexCache(url);
  const cached = yield* cache.read;
  const fallback = hasFallback(cached?.index);
  const seconds = fallback ? FETCH_SECONDS.fallback : FETCH_SECONDS.required;
  const retry = (yield* OnlineAcquisition) && !fallback;
  const fetched = yield* Effect.result(fetchIndex(url, seconds, retry));
  if (Result.isFailure(fetched)) {
    const { failure } = fetched;
    if (cached !== undefined && failure.kind === "index-unavailable")
      return { index: cached.index, staleBecause: failure };
    return yield* failure;
  }
  if (cached?.document === fetched.success) return { index: cached.index };
  const index = yield* decodeSourceIndex(fetched.success);
  yield* cache.write(fetched.success);
  return { index };
});

/** The index entries `lando create index:<name>` can use. */
export const reviewedTemplates = (index: SourceIndex) =>
  index.entries.filter(({ kind, locator }) => kind === "template" && locator.kind === "git");

/** The pinned source of one reviewed template. */
export const findReviewedTemplate = (index: SourceIndex, name: string) => {
  const found = index.lookup(name);
  if (found.status !== "found" || found.entry.kind !== "template" || found.entry.locator.kind !== "git")
    return undefined;
  return { locator: found.entry.locator, runnableDigest: found.entry.runnableDigest };
};

export const reviewedTemplateNames = (index: SourceIndex) => reviewedTemplates(index).map(({ name }) => name);

/** Template names in the cached index, read from disk only. No usable copy means no names. */
export const cachedReviewedTemplateNames = Effect.fnUntraced(
  function* (override: string | undefined) {
    const url = yield* resolveIndexUrl(override);
    const cache = yield* openIndexCache(url);
    const cached = yield* cache.read;
    return cached === undefined ? [] : reviewedTemplateNames(cached.index);
  },
  Effect.orElseSucceed((): readonly string[] => []),
);
