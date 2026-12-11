import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TLSSocket, type TlsOptions, createServer } from "node:tls";

import { DOCKER_TLS_FIXTURES } from "./docker-tls-fixtures.ts";

export { DOCKER_TLS_FIXTURES } from "./docker-tls-fixtures.ts";

export interface FakeTlsEngine {
  readonly host: string;
  /** The subject CN of each client certificate the engine accepted. */
  readonly clientNames: ReadonlyArray<string>;
  /** Request lines, one per request read after a completed handshake. */
  readonly requests: ReadonlyArray<string>;
  /** Application bytes received from any client, including ones the handshake rejected. */
  readonly receivedBytes: () => number;
  readonly close: () => Promise<void>;
}

export interface FakeTlsEngineOptions {
  readonly certificate?: string;
  readonly key?: string;
  /** The CA a client certificate must chain to. */
  readonly clientCa?: string;
  /** TLS 1.2 refuses a client certificate inside the handshake instead of after it. */
  readonly maxVersion?: TlsOptions["maxVersion"];
}

const INFO = JSON.stringify({ ID: "fake-tls-engine", OperatingSystem: "fake" });

/** A loopback engine that requires a verified client certificate and answers every request with `/info`. */
export const startFakeTlsEngine = async (options: FakeTlsEngineOptions = {}): Promise<FakeTlsEngine> => {
  const clientNames: string[] = [];
  const requests: string[] = [];
  let receivedBytes = 0;
  const sockets = new Set<TLSSocket>();
  const server = createServer(
    {
      cert: options.certificate ?? DOCKER_TLS_FIXTURES.engineCertificate,
      key: options.key ?? DOCKER_TLS_FIXTURES.engineKey,
      ca: options.clientCa ?? DOCKER_TLS_FIXTURES.engineCa,
      requestCert: true,
      rejectUnauthorized: true,
      ...(options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion }),
    },
    (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      const name = socket.getPeerCertificate().subject?.CN;
      if (typeof name === "string") clientNames.push(name);
      let buffered = "";
      socket.on("data", (chunk: Buffer) => {
        receivedBytes += chunk.byteLength;
        buffered += chunk.toString("latin1");
        const end = buffered.indexOf("\r\n\r\n");
        if (end === -1) return;
        requests.push(buffered.slice(0, buffered.indexOf("\r\n")));
        buffered = "";
        socket.end(
          `HTTP/1.1 200 OK\r\nApi-Version: 1.43\r\nContent-Type: application/json\r\nContent-Length: ${INFO.length}\r\nConnection: close\r\n\r\n${INFO}`,
        );
      });
    },
  );
  server.on("tlsClientError", () => {});
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return {
    host: `tcp://127.0.0.1:${port}`,
    clientNames,
    requests,
    receivedBytes: () => receivedBytes,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
};

/** Writes `ca.pem`, `cert.pem`, and `key.pem` the way `docker --tlsverify` expects them in `dir`. */
export const writeDockerTlsFiles = (
  dir: string,
  files: Partial<Record<"ca.pem" | "cert.pem" | "key.pem", string>> = {
    "ca.pem": DOCKER_TLS_FIXTURES.engineCa,
    "cert.pem": DOCKER_TLS_FIXTURES.clientCertificate,
    "key.pem": DOCKER_TLS_FIXTURES.clientKey,
  },
): string => {
  mkdirSync(dir, { recursive: true });
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(dir, file), contents);
  return dir;
};
