import {
  SOURCE_INDEX_MAX_BYTES,
  type SourceIndex,
  decodeSourceIndex,
} from "@lando/engine/templates/source-index";
import { mapHttpClientError } from "@lando/http-client/downloader-errors";
import { fetchFailure } from "@lando/http-client/downloader-failure";
import { isTransientHttpStatus } from "@lando/http-client/downloader-transient";
import { RequestPolicy } from "@lando/http-client/live";
import { acquireColdConfig } from "@lando/paths";
import { coldSettings } from "@lando/paths/config-sources";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { type DownloadFetchError, TemplateSourceError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Clock, Duration, Effect, Option, Result, Schema, Stream } from "effect";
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
const fetchIndexFailure = ({ message, remediation, reason = "transport", status }: DownloadFetchError) =>
  new TemplateSourceError({
    kind: reason === "http-status" && !isTransientHttpStatus(status) ? "index-response" : "index-unavailable",
    message,
    remediation,
    reason,
  });

const fetchIndex = Effect.fnUntraced(function* (url: string, seconds: number) {
  const source = { origin: new URL(url).origin, filename: "the reviewed template index" };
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
    if (response.status !== 200)
      return yield* fetchIndexFailure(
        fetchFailure(source, { reason: "http-status", status: response.status }),
      );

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
        : fetchIndexFailure(mapHttpClientError(error, source, createStandaloneRedactor("secrets"))),
    ),
    Effect.timeoutOrElse({
      duration: Duration.seconds(seconds),
      orElse: () =>
        Effect.fail(
          fetchIndexFailure(
            fetchFailure(source, {
              reason: "timeout",
              detail: `the download timed out after ${seconds} seconds`,
            }),
          ),
        ),
    }),
  );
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
  const seconds = hasFallback(cached?.index) ? FETCH_SECONDS.fallback : FETCH_SECONDS.required;
  const fetched = yield* Effect.result(fetchIndex(url, seconds));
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
