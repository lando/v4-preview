import { Effect, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../../src/engine-api.ts";
import { TAR_BLOCK_SIZE, endOfArchive, padToBlock } from "../../src/tar.ts";

export interface TarFile {
  readonly path: string;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly text: string;
  /** The file's own header and content, as the engine would answer a read of it. */
  readonly archive: Uint8Array;
}

/** The regular files of an uncompressed ustar archive; any other entry fails. */
export const tarFiles = (archive: Uint8Array): ReadonlyArray<TarFile> => {
  const text = (offset: number, size: number) =>
    new TextDecoder().decode(archive.subarray(offset, offset + size)).split("\0")[0] ?? "";
  const files: TarFile[] = [];
  for (let offset = 0; archive[offset] !== undefined && archive[offset] !== 0; ) {
    if (archive[offset + 156] !== "0".charCodeAt(0)) throw new TypeError("Expected only regular files.");
    const octal = (field: number, size: number) => Number.parseInt(text(offset + field, size), 8);
    const size = octal(124, 12);
    const prefix = text(offset + 345, 155);
    const end = offset + TAR_BLOCK_SIZE + size + padToBlock(size);
    files.push({
      path: `/${prefix === "" ? "" : `${prefix}/`}${text(offset, 100)}`,
      mode: octal(100, 8),
      uid: octal(108, 8),
      gid: octal(116, 8),
      text: text(offset + TAR_BLOCK_SIZE, size),
      archive: Buffer.concat([archive.subarray(offset, end), endOfArchive()]),
    });
    offset = end;
  }
  return files;
};

// The contract fakes name containers by name, `<name>-id`, or `<name>-g<n>-id` after a recreation.
const archivePath = (path: string) => {
  const url = new URL(path, "http://fake-engine");
  const container = /^\/containers\/([^/]+?)(?:(?:-g\d+)?-id)?\/archive$/u.exec(url.pathname)?.[1];
  const target = url.searchParams.get("path");
  return container === undefined || target === null ? undefined : { container, target };
};

/** Gives a hand-written fake engine what secret files need: archives written at `/`, and start times. */
export const installSecretFileArchives = (api: EngineHttpApi): void => {
  const { request, stream } = api;
  if (request === undefined || stream === undefined)
    throw new TypeError("Secret file archives require request and stream.");
  const written = new Map<string, Map<string, Uint8Array>>();
  /** Containers created here, by name, and their latest start; zero before the first. */
  const starts = new Map<string, number>();
  let started = 0;
  Object.assign(api, {
    request: (input: EngineHttpRequest) => {
      if (input.method === "HEAD") return Effect.succeed({ status: 200, body: "" });
      const upload = input.method === "PUT" ? archivePath(input.path) : undefined;
      if (upload?.target === "/" && input.stdin !== undefined) {
        const { stdin } = input;
        return Effect.promise(async () => {
          const files = written.get(upload.container) ?? new Map<string, Uint8Array>();
          for (const file of tarFiles(await new Response(stdin).bytes())) files.set(file.path, file.archive);
          written.set(upload.container, files);
          return { status: 200, body: "" };
        });
      }
      if (input.method === "POST" && input.path.startsWith("/containers/create?")) {
        const name = new URL(input.path, "http://fake-engine").searchParams.get("name") ?? "";
        starts.set(name, 0);
        written.delete(name);
      }
      const [, container, action] =
        /^\/containers\/([^/?]+?)(?:(?:-g\d+)?-id)?\/(start|json)$/u.exec(input.path) ?? [];
      if (container !== undefined && action === "start") starts.set(container, ++started);
      return request(input).pipe(
        Effect.map((response) => {
          const start = starts.get(container ?? "");
          if (start === undefined || response.status !== 200 || action !== "json") return response;
          const body = JSON.parse(response.body);
          const State = {
            ...body.State,
            StartedAt:
              start === 0
                ? "0001-01-01T00:00:00Z"
                : new Date(Date.UTC(2026, 0, 1, 0, 0, start)).toISOString(),
          };
          return { ...response, body: JSON.stringify({ ...body, State }) };
        }),
      );
    },
    stream: (input: EngineHttpRequest) => {
      const read = input.method === "GET" ? archivePath(input.path) : undefined;
      const archive = read === undefined ? undefined : written.get(read.container)?.get(read.target);
      return archive === undefined ? stream(input) : Stream.make(archive);
    },
  });
};
