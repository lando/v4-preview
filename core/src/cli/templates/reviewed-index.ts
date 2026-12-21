import { SOURCE_INDEX_MAX_BYTES, decodeSourceIndex } from "@lando/engine/templates/source-index";
import { RequestPolicy } from "@lando/http-client/live";
import { acquireColdConfig } from "@lando/paths";
import { coldSettings } from "@lando/paths/config-sources";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplateSourceError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Clock, Effect, Result, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { CliInvocation } from "../../runtime/invocation-context";

const DEFAULT_SOURCE_INDEX_URL = "https://raw.githubusercontent.com/lando/v4-preview/main/source-index.json";

const IndexCache = Schema.NullOr(
  Schema.Struct({ urlHash: Schema.String, fetchedAt: Schema.Number, document: Schema.String }),
);

const indexFailure = (kind: TemplateSourceError["kind"], message: string) =>
  new TemplateSourceError({
    kind,
    message,
    remediation: "Check the reviewed source index URL and retry.",
  });

const fetchIndex = Effect.fnUntraced(function* (url: string) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* client
    .get(url, { headers: { accept: "application/json" } })
    // The 15s overall deadline in loadReviewedIndex governs; no ambient stall override.
    .pipe(
      Effect.provideService(RequestPolicy, {
        redirect: "manual",
        headersTimeoutMs: false,
        bodyIdleTimeoutMs: false,
      }),
    );
  if (response.status !== 200)
    return yield* indexFailure(
      response.status === 404 ? "index-unavailable" : "index-response",
      `The reviewed source index returned HTTP ${response.status}.`,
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
}, Effect.scoped);

export const loadReviewedIndex = Effect.fn("Template.loadReviewedIndex")(function* (
  override: string | undefined,
  { optionalDefault }: { readonly optionalDefault: boolean },
) {
  const invocation = yield* CliInvocation;
  let configured: unknown;
  if (override === undefined) {
    const setting = yield* Effect.try({
      try: () =>
        coldSettings(
          acquireColdConfig(invocation).layers.filter(
            ({ layer }) => layer === "config-file" || layer === "config-drop-in",
          ),
        )(["sources", "indexUrl"]),
      catch: () => indexFailure("index-config", "Could not read the global source index setting."),
    });
    if (setting._tag === "unreadable")
      return yield* indexFailure("index-config", "Could not read the global source index setting.");
    if (setting._tag === "known") configured = setting.value;
  }
  const requested = override ?? (configured === undefined ? DEFAULT_SOURCE_INDEX_URL : configured);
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
    return yield* indexFailure("index-url", "The source index URL must use credential-free HTTPS.");
  const url = parsed.href;
  const nullable = optionalDefault && override === undefined && configured === undefined;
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
    .pipe(Effect.catchTag("StateStoreError", () => Effect.succeed(undefined)));
  const readCache =
    bucket === undefined
      ? Effect.succeed(null)
      : bucket.get.pipe(Effect.catchTag("StateStoreError", () => Effect.succeed(null)));
  const result = yield* Effect.result(fetchIndex(url).pipe(Effect.timeout("15 seconds")));
  if (Result.isFailure(result)) {
    if (result.failure instanceof TemplateSourceError) {
      if (nullable && result.failure.kind === "index-unavailable") return undefined;
      return yield* result.failure;
    }
    const cached = yield* readCache;
    if (cached?.urlHash === urlHash) return yield* decodeSourceIndex(cached.document);
    if (nullable) return undefined;
    return yield* indexFailure(
      "index-unavailable",
      "Could not contact the reviewed source index and no cached copy is available.",
    );
  }

  const index = yield* decodeSourceIndex(result.success);
  if (bucket !== undefined) {
    const cached = yield* readCache;
    if (cached?.urlHash !== urlHash || cached.document !== result.success) {
      yield* bucket
        .set({ urlHash, fetchedAt: yield* Clock.currentTimeMillis, document: result.success })
        .pipe(Effect.catchTag("StateStoreError", () => Effect.void));
    }
  }
  return index;
});
