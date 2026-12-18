import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ConnectionOptions, type TLSSocket, connect, createSecureContext } from "node:tls";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Redacted, Result } from "effect";

import type { EngineHttpRequest, ProviderErrorContext } from "../engine-api.ts";
import { redactDetails, redactString, redactorFor } from "../redact.ts";
import { type SocketHttpConnection, socketHttpConnection } from "../transport.ts";

/** Mutual TLS for a TCP Docker endpoint: the engine must present a certificate `ca` signed. */
export interface DockerTlsMaterial {
  /** Where the files came from, named in failures. */
  readonly directory: string;
  readonly ca: string;
  readonly cert: string;
  readonly key: Redacted.Redacted<string>;
}

export const DOCKER_TLS_FILES = ["ca.pem", "cert.pem", "key.pem"] as const;

const errorCode = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = Reflect.get(cause, "code");
  return typeof code === "string" ? code : undefined;
};

// Only the error code: OpenSSL messages are generic, and nothing here may echo file contents.
const loadProblem = (load: () => unknown): string | undefined => {
  try {
    load();
    return undefined;
  } catch (cause) {
    return errorCode(cause) ?? "unknown error";
  }
};

/**
 * Reads `ca.pem`, `cert.pem`, and `key.pem` from `directory` and checks that TLS can load them, so a
 * missing, empty, or malformed file fails before any connection. The failure names the file and an
 * OpenSSL error code, never its contents.
 */
export const readDockerTlsMaterial = (directory: string): Result.Result<DockerTlsMaterial, string> => {
  const contents: string[] = [];
  for (const file of DOCKER_TLS_FILES) {
    const path = join(directory, file);
    try {
      contents.push(readFileSync(path, "utf8"));
    } catch (cause) {
      return Result.fail(`${path} ${errorCode(cause) === "ENOENT" ? "does not exist" : "cannot be read"}`);
    }
    // TLS treats an empty CA as "no CA" and would fall back to the system roots.
    if (contents.at(-1)?.trim() === "") return Result.fail(`${path} is empty`);
  }
  const [ca = "", cert = "", key = ""] = contents;
  const invalid = (file: string, what: string, code: string) =>
    Result.fail(`${join(directory, file)} is not a valid PEM ${what} (${code})`);
  const caProblem = loadProblem(() => createSecureContext({ ca }));
  if (caProblem !== undefined) return invalid("ca.pem", "certificate", caProblem);
  const certProblem = loadProblem(() => createSecureContext({ cert }));
  if (certProblem !== undefined) return invalid("cert.pem", "certificate", certProblem);
  const keyProblem = loadProblem(() => createSecureContext({ key }));
  if (keyProblem !== undefined) return invalid("key.pem", "private key", keyProblem);
  const pairProblem = loadProblem(() => createSecureContext({ cert, key }));
  if (pairProblem !== undefined) {
    return Result.fail(`cert.pem and key.pem in ${directory} are not a matching pair (${pairProblem})`);
  }
  return Result.succeed({ directory, ca, cert, key: Redacted.make(key) });
};

type DockerTlsFailureReason = "material" | "server-certificate" | "client-certificate" | "handshake";

/**
 * A TLS failure on a connection to a Docker engine, carrying only a reason and an error code. It
 * never keeps the native error, so nothing that renders it can reach the material.
 */
class DockerTlsFailure extends Error {
  readonly reason: DockerTlsFailureReason;
  readonly code: string | undefined;

  constructor(reason: DockerTlsFailureReason, code: string | undefined) {
    super(`Docker engine TLS failure: ${reason}${code === undefined ? "" : ` (${code})`}.`);
    this.name = "DockerTlsFailure";
    this.reason = reason;
    this.code = code;
  }
}

// The alerts an engine sends when it required a client certificate or rejected the one it got.
const CLIENT_CERTIFICATE_ALERT =
  /_ALERT_(?:CERTIFICATE_REQUIRED|BAD_CERTIFICATE|UNSUPPORTED_CERTIFICATE|CERTIFICATE_REVOKED|CERTIFICATE_EXPIRED|CERTIFICATE_UNKNOWN|UNKNOWN_CA)$/u;

const peerFailure = (code: string | undefined): DockerTlsFailure =>
  new DockerTlsFailure(
    code !== undefined && CLIENT_CERTIFICATE_ALERT.test(code) ? "client-certificate" : "handshake",
    code,
  );

/** Resolves once the handshake verified the engine, never at the bare TCP `connect`. */
export const connectTlsSocket = async (socket: TLSSocket, signal?: AbortSignal): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    let connected = false;
    const cleanup = () => {
      socket.off("connect", onConnect);
      socket.off("secureConnect", onSecureConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (cause: unknown) => {
      cleanup();
      socket.destroy();
      reject(cause);
    };
    const onConnect = () => {
      connected = true;
    };
    const onSecureConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (cause: Error) => {
      if (!connected) return fail(cause);
      const code = errorCode(cause);
      // Set only when this side rejected the engine's certificate.
      fail(socket.authorizationError ? new DockerTlsFailure("server-certificate", code) : peerFailure(code));
    };
    const onClose = () =>
      fail(connected ? peerFailure(undefined) : new Error("The connection closed before it opened."));
    const onAbort = () => fail(new DOMException("Socket connection aborted.", "AbortError"));

    if (signal?.aborted) {
      onAbort();
      return;
    }
    socket.once("connect", onConnect);
    socket.once("secureConnect", onSecureConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

const isTlsCode = (code: string | undefined): boolean =>
  code !== undefined && (code.startsWith("ERR_SSL_") || code.includes("_ALERT_"));

/**
 * A TLS 1.3 engine checks the client certificate after the client's handshake completes, so its
 * refusal arrives as an alert or a bare close before the engine answers anything.
 */
const tlsHttpConnection = (socket: TLSSocket): SocketHttpConnection => {
  const inner = socketHttpConnection(socket);
  let answered = false;
  let destroyed = false;
  return {
    [Symbol.asyncIterator]: () => {
      const iterator = inner[Symbol.asyncIterator]();
      return {
        next: async () => {
          let result: IteratorResult<Uint8Array>;
          try {
            result = await iterator.next();
          } catch (cause) {
            if (answered || destroyed || !isTlsCode(errorCode(cause))) throw cause;
            throw peerFailure(errorCode(cause));
          }
          if (!result.done) answered = true;
          else if (!answered && !destroyed) throw peerFailure(undefined);
          return result;
        },
        return: async () => iterator.return?.() ?? { done: true, value: undefined },
      };
    },
    write: (data) => inner.write(data),
    end: () => inner.end(),
    destroy: () => {
      destroyed = true;
      inner.destroy();
    },
  };
};

/** Opens a verified TLS connection; material TLS cannot load fails without echoing it. */
export const openTlsConnection = async (
  target: ConnectionOptions,
  signal?: AbortSignal,
): Promise<SocketHttpConnection> => {
  let socket: TLSSocket;
  try {
    socket = connect(target);
  } catch (cause) {
    throw new DockerTlsFailure("material", errorCode(cause));
  }
  await connectTlsSocket(socket, signal);
  return tlsHttpConnection(socket);
};

const causeChain = function* (cause: unknown): Generator<unknown> {
  let current = cause;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    yield current;
    current = Reflect.get(current, "cause");
  }
};

const tlsFailureIn = (cause: unknown): DockerTlsFailure | undefined => {
  for (const link of causeChain(cause)) if (link instanceof DockerTlsFailure) return link;
  return undefined;
};

const tlsFailureText = (
  reason: DockerTlsFailureReason,
  directory: string | undefined,
): { readonly message: string; readonly remediation: string } => {
  if (directory === undefined) {
    // Plain https:// with no TLS material: verified against the system CA roots, no client cert.
    const fix =
      "Set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH to the directory with the engine's CA (ca.pem) and this client's certificate and key (cert.pem, key.pem), then retry.";
    switch (reason) {
      case "server-certificate":
        return {
          message: "The Docker engine's TLS certificate did not verify against the system CA roots.",
          remediation: `If the engine uses a private CA, ${fix.charAt(0).toLowerCase()}${fix.slice(1)}`,
        };
      case "client-certificate":
        return {
          message: "The Docker engine refused the connection's client certificate, and none was presented.",
          remediation: fix,
        };
      default:
        return {
          message: "The TLS connection to the Docker engine closed before the engine answered.",
          remediation: `Check that the endpoint is the engine's TLS port (2376 by default). If the engine requires a client certificate or a private CA, ${fix.charAt(0).toLowerCase()}${fix.slice(1)}`,
        };
    }
  }
  const check =
    "`docker version` with the same DOCKER_HOST and DOCKER_CERT_PATH, or the same Docker context, checks the same files.";
  switch (reason) {
    case "material":
      return {
        message: `The TLS files in ${directory} could not be loaded.`,
        remediation: `Replace ca.pem, cert.pem, and key.pem with the PEM files \`docker --tlsverify\` uses for this engine, then retry. ${check}`,
      };
    case "server-certificate":
      return {
        message: `The Docker engine's TLS certificate did not verify against ca.pem in ${directory}.`,
        remediation: `Put the CA that signed the engine's certificate in ca.pem and make sure that certificate names the host Lando connects to, then retry. ${check}`,
      };
    case "client-certificate":
      return {
        message: `The Docker engine refused the client certificate (cert.pem in ${directory}).`,
        remediation: `Use a cert.pem and key.pem signed by a CA the engine trusts (its --tlscacert), then retry. ${check}`,
      };
    case "handshake":
      return {
        message: "The TLS connection to the Docker engine closed before the engine answered.",
        remediation: `Check that the endpoint is the engine's TLS port (2376 by default), that the engine's certificate is signed by ca.pem in ${directory}, and that the engine trusts the CA that signed cert.pem, then retry. ${check}`,
      };
  }
};

/** A TLS failure as one that names the files to fix; its cause holds only the reason and code. */
export const dockerTlsFailure = (
  ctx: ProviderErrorContext,
  tls: DockerTlsMaterial | undefined,
  request: EngineHttpRequest,
  cause: unknown,
): ProviderUnavailableError | undefined => {
  const failure = tlsFailureIn(cause);
  if (failure === undefined) return undefined;
  const text = tlsFailureText(failure.reason, tls?.directory);
  return new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "docker-api",
    message: redactString(
      failure.code === undefined ? text.message : `${text.message} (${failure.code})`,
      redactorFor(ctx),
    ),
    details: redactDetails(
      {
        method: request.method,
        path: request.path,
        reason: `tls-${failure.reason}`,
        ...(failure.code === undefined ? {} : { code: failure.code }),
      },
      redactorFor(ctx),
    ),
    remediation: text.remediation,
    cause: failure,
  });
};
