import { SOURCE_INDEX_MAX_BYTES, decodeSourceIndex } from "@lando/engine/templates/source-index";
import { RequestPolicy } from "@lando/http-client/live";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStore } from "@lando/sdk/services";
import { Clock, Effect, Result, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { TemplateSourceError } from "./files";

const DEFAULT_SOURCE_INDEX_URL = "https://raw.githubusercontent.com/lando/v4-preview/main/source-index.json";

const IndexCache = Schema.NullOr(
  Schema.Struct({ urlHash: Schema.String, fetchedAt: Schema.Number, document: Schema.String }),
);

const indexFailure = (kind: string, message: string) =>
  new TemplateSourceError({
    kind,
    message,
    remediation: "Check the reviewed source index URL and retry.",
  });

const fetchIndex = Effect.fnUntraced(function* (url: string) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* client
    .get(url, { headers: { accept: "application/json" } })
    .pipe(Effect.provideService(RequestPolicy, { redirect: "error" }));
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

export const loadReviewedIndex = Effect.fn("Template.loadReviewedIndex")(function* () {
  const url = DEFAULT_SOURCE_INDEX_URL;
  const store = yield* StateStore;
  const bucket = yield* store.open({
    root: "userCache",
    key: "source-index.json",
    schema: IndexCache,
    version: 1,
    default: null,
    lock: "advisory",
    onCorrupt: "discard",
  });
  const urlHash = sha256Hex(url);
  const result = yield* Effect.result(fetchIndex(url).pipe(Effect.timeout("15 seconds")));
  if (Result.isFailure(result)) {
    if (result.failure instanceof TemplateSourceError) return yield* result.failure;
    const cached = yield* bucket.get;
    if (cached?.urlHash === urlHash) return yield* decodeSourceIndex(cached.document);
    return yield* indexFailure(
      "index-unavailable",
      "Could not contact the reviewed source index and no cached copy is available.",
    );
  }

  const index = yield* decodeSourceIndex(result.success);
  yield* bucket.set({ urlHash, fetchedAt: yield* Clock.currentTimeMillis, document: result.success });
  return index;
});
