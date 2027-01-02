import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { LIBPOD_API_PREFIX } from "@lando/container-runtime/podman/api-client";
import { PODMAN_STORAGE_IDENTITY_VOLUME as marker } from "@lando/container-runtime/podman/storage-identity";
import { Option, Schema } from "effect";

const markerPath = `/volumes/${marker}`;
const canonicalPath = `${LIBPOD_API_PREFIX}${markerPath}`;
const uuidLabel = "dev.lando.storage-identity";
const versionLabel = "dev.lando.storage-identity-version";
const Labels = Schema.Record(Schema.String, Schema.String);
const decodeVolume = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        Name: Schema.optionalKey(Schema.String),
        Driver: Schema.optionalKey(Schema.String),
        Labels: Schema.optionalKey(Labels),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

type MarkerView = "original" | "replacement" | "missing";
export type MarkerMode = Exclude<MarkerView, "missing"> | "fresh";
export type MarkerReply = {
  readonly status: number;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly connection: Socket | null;
};
type StorageUuid = ReturnType<typeof crypto.randomUUID>;
type Absence = { readonly connection: Socket; readonly id: StorageUuid | undefined };

const isStorageUuid = (value: string | undefined): value is StorageUuid =>
  value !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

const syntheticMarker = (id: StorageUuid) => ({
  Name: marker,
  Driver: "local",
  Options: {},
  Labels: { [versionLabel]: "1", [uuidLabel]: id },
});

const markerDocument = (reply: MarkerReply) => {
  if (reply.status !== 200) return;
  const document = Option.getOrUndefined(decodeVolume(reply.body));
  const id = document?.Labels?.[uuidLabel];
  if (document !== undefined && isStorageUuid(id)) return { document, id };
};

const send = (result: ServerResponse, status: number, body: object) =>
  result.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

export function makeIdentityMarker(options: {
  readonly mode: MarkerMode;
  readonly read: (path: string) => Promise<MarkerReply>;
  readonly isCurrent: (connection: Socket) => boolean;
}) {
  const { mode, read, isCurrent } = options;
  let view: MarkerView = mode === "replacement" ? "replacement" : "original";
  let phase: "fresh" | "active" | "retiring" = mode === "fresh" ? "fresh" : "active";
  let upstreamOnly = mode === "replacement";
  let absence: Absence | undefined;
  let replacement = crypto.randomUUID();
  let creates = 0;

  const observe = async (path: string, proposed?: StorageUuid) => {
    const reply = await read(path);
    if (upstreamOnly) return { reply };
    if (reply.status === 404) {
      // A missing alternate route is not proof that the volume is missing.
      const proof = path === canonicalPath ? reply : await read(canonicalPath);
      const connection = proof.connection;
      if (
        proof.status === 404 &&
        connection !== null &&
        isCurrent(connection) &&
        (absence === undefined || absence.connection === connection)
      ) {
        const pending = phase === "fresh" ? proposed : undefined;
        const id =
          absence?.id ??
          pending ??
          (phase === "active" && mode === "original" ? crypto.randomUUID() : undefined);
        absence = { connection, id };
        return { reply, synthetic: id };
      }
    }
    // Once upstream evidence was seen or the connection changed, never synthesize on a later 404.
    upstreamOnly = true;
    return { reply };
  };

  const unavailable = (result: ServerResponse) => {
    upstreamOnly = true;
    result.writeHead(502).end();
  };

  const inspect = async (path: string, result: ServerResponse) => {
    if (view === "missing") return send(result, 404, { message: "no such volume" });
    const { reply, synthetic } = await observe(path);
    const observed = phase === "fresh" || view === "replacement" ? markerDocument(reply) : undefined;
    if (phase === "fresh" && (reply.status === 404 || observed !== undefined)) {
      return send(result, 404, { message: "no such volume" });
    }
    if (view === "replacement") {
      const id = synthetic ?? observed?.id;
      if (id !== undefined) {
        while (replacement === id) replacement = crypto.randomUUID();
        // Change only the UUID. Malformed metadata remains malformed to the production reader.
        return send(
          result,
          200,
          observed === undefined
            ? syntheticMarker(replacement)
            : {
                ...observed.document,
                Labels: { ...observed.document.Labels, [uuidLabel]: replacement },
              },
        );
      }
    } else if (synthetic !== undefined) {
      return send(result, 200, syntheticMarker(synthetic));
    }
    return result.writeHead(reply.status, reply.headers).end(reply.body);
  };

  const create = async (client: IncomingMessage, result: ServerResponse, forward: (body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const volume = Option.getOrUndefined(decodeVolume(body.toString("utf8")));
    if (volume === undefined) return result.writeHead(400).end();
    if (volume.Name !== marker) return forward(body);

    creates++;
    if (phase !== "fresh" || view !== "original") return send(result, 409, { message: "reserved marker" });
    const proposed = volume.Labels?.[uuidLabel];
    if (volume.Driver !== "local" || volume.Labels?.[versionLabel] !== "1" || !isStorageUuid(proposed)) {
      return result.writeHead(400).end();
    }
    const { reply, synthetic } = await observe(canonicalPath, proposed);
    if (phase !== "fresh") return send(result, 409, { message: "reserved marker" });
    const winner = markerDocument(reply);
    if (winner !== undefined) {
      phase = "active";
      // A concurrent creator won. The next GET must see the real marker.
      return send(result, 409, winner.document);
    }
    if (synthetic !== undefined) {
      phase = "active";
      return send(result, 201, syntheticMarker(synthetic));
    }
    return unavailable(result);
  };

  return {
    route(
      input: {
        readonly url: URL;
        readonly path: string;
        readonly client: IncomingMessage;
        readonly result: ServerResponse;
      },
      forward: (body?: Buffer) => void,
    ) {
      const { url, path, client, result } = input;
      if (path === markerPath || path === `${markerPath}/json`) {
        if (client.method !== "GET") result.writeHead(405).end();
        else void inspect(url.pathname + url.search, result).catch(() => unavailable(result));
      } else if (client.method === "POST" && path.endsWith("/prune")) {
        // These fixtures delete individually. No prune may touch the real marker or other apps.
        result.writeHead(405).end();
      } else if (client.method === "POST" && path === "/volumes/create") {
        void create(client, result, forward).catch(() => unavailable(result));
      } else {
        forward();
      }
    },
    canForward: () => absence?.id === undefined || isCurrent(absence.connection),
    get createRequests() {
      return creates;
    },
    reportStorage(value: MarkerView) {
      view = value;
    },
    restoreForRetirement() {
      phase = "retiring";
      view = "original";
    },
  };
}
