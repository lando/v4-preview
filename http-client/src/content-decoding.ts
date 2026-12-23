/**
 * Strict `Content-Encoding` decoding for the production transports. Bun's own `fetch` decoding
 * resolves with whatever it decoded when a compressed body is cut short but framed correctly, and
 * `node:zlib` does the same for zstd; `DecompressionStream` rejects both.
 */
import type { HttpTransports } from "./network-request.ts";

interface ContentCoding {
  readonly name: string;
  /** Given the first two wire bytes, or fewer when the body ends sooner. */
  readonly format: (head: Uint8Array) => Bun.CompressionFormat;
  /** The code Bun's `fetch` puts on a body it cannot decode. */
  readonly code: string;
}

const gzip: ContentCoding = { name: "gzip", format: () => "gzip", code: "ZlibError" };

const CONTENT_CODINGS: ReadonlyMap<string, ContentCoding> = new Map([
  ["gzip", gzip],
  ["x-gzip", gzip],
  [
    "deflate",
    {
      name: "deflate",
      // Some servers send raw DEFLATE under this name, which can also start with a zlib-like byte.
      format: ([cmf = 0, flg = 0]) =>
        (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0 ? "deflate" : "deflate-raw",
      code: "ZlibError",
    },
  ],
  ["br", { name: "br", format: () => "brotli", code: "BrotliDecompressionError" }],
  ["zstd", { name: "zstd", format: () => "zstd", code: "ZstdDecompressionError" }],
]);

/** Bun's default `Accept-Encoding`, which it stops sending under `decompress: false`. */
const ACCEPT_ENCODING = "gzip, deflate, br, zstd";

/** The one coding to undo. Unknown and stacked codings stay encoded, as Bun's `fetch` leaves them. */
const contentCoding = (headers: Headers): ContentCoding | undefined => {
  const header = headers.get("content-encoding");
  if (header === null) return undefined;
  const [name, ...stacked] = header
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "" && token !== "identity");
  return name === undefined || stacked.length > 0 ? undefined : CONTENT_CODINGS.get(name);
};

const decodeStream = (
  wire: ReadableStream<Uint8Array<ArrayBuffer>>,
  coding: ContentCoding,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  const reader = wire.getReader();
  let wireFailed = false;
  const read = () =>
    reader.read().catch((error: unknown) => {
      wireFailed = true;
      throw error;
    });
  const open = (head: Uint8Array<ArrayBuffer>) => {
    let pending: Uint8Array<ArrayBuffer> | undefined = head;
    return new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        async pull(controller) {
          const chunk = pending ?? (await read()).value;
          pending = undefined;
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    )
      .pipeThrough(new DecompressionStream(coding.format(head)))
      .getReader();
  };
  let decoded: ReturnType<typeof open> | undefined;
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        if (decoded === undefined) {
          let head = new Uint8Array();
          while (head.length < 2) {
            const next = await read();
            if (next.done) break;
            head = head.length === 0 ? next.value : Buffer.concat([head, next.value]);
          }
          // An empty body is valid whatever encoding its headers name.
          if (head.length === 0) return controller.close();
          decoded = open(head);
        }
        try {
          const chunk = await decoded.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        } catch (error) {
          if (wireFailed) throw error;
          const detail = error instanceof Error ? `: ${error.message}` : "";
          throw Object.assign(
            new TypeError(`the ${coding.name} response body is incomplete or corrupt${detail}`, {
              cause: error,
            }),
            { code: coding.code },
          );
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
};

/** Build a `Response` for a wire reply, including statuses the constructor refuses. */
export const makeWireResponse = (
  body: ReadableStream<Uint8Array<ArrayBuffer>> | null,
  init: {
    readonly status: number;
    readonly statusText?: string;
    readonly headers: Headers;
    readonly url: string;
  },
): Response => {
  const { status, statusText, headers, url } = init;
  const standardStatus = status === 101 || (status >= 200 && status <= 599);
  const coding = body === null ? undefined : contentCoding(headers);
  const response = new Response(body === null || coding === undefined ? body : decodeStream(body, coding), {
    status: standardStatus ? status : 500,
    ...(statusText === undefined ? {} : { statusText }),
    headers,
  });
  if (!standardStatus) Object.defineProperty(response, "status", { value: status, configurable: true });
  Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
};

/** Wrap Bun's `fetch` so a compressed body that is cut short or corrupt fails instead of truncating. */
export const strictDecodingFetch =
  (fetch: HttpTransports["fetch"]): HttpTransports["fetch"] =>
  async (url, init) => {
    const headers = new Headers(init.headers);
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", ACCEPT_ENCODING);
    const response = await fetch(url, { ...init, headers, decompress: false });
    return contentCoding(response.headers) === undefined
      ? response
      : makeWireResponse(response.body, response);
  };
