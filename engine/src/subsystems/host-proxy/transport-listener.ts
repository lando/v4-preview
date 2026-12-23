import { chmod, lstat } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { setImmediate as waitImmediate } from "node:timers/promises";
import {
  HostProxySocketStaleError,
  HostProxyTransportUnavailableError,
  causeMessage,
} from "@lando/sdk/errors";
import { Effect } from "effect";

import { ensureHostProxyContainerDirectory, verifyHostProxyContainerDirectory } from "./run-directory.ts";
import type { HostProxyRunLandoSessionOptions, HostProxySessionPaths } from "./transport-session.ts";

export interface HostProxyListenResult {
  readonly socketOwned: boolean;
  readonly url?: string;
  readonly containerUrl?: string;
}

const hasErrorCode = (cause: Error): cause is Error & { readonly code: unknown } => "code" in cause;

const listenFailure = (
  cause: Error,
  socketPath: string,
): HostProxySocketStaleError | HostProxyTransportUnavailableError => {
  const code = hasErrorCode(cause) && typeof cause.code === "string" ? cause.code : "";
  if (code === "EADDRINUSE") {
    return new HostProxySocketStaleError({
      message: `Host-proxy socket already exists at ${socketPath}.`,
      socketPath,
      remediation: "Run `lando app:cache:refresh` or `lando apps:poweroff`, then start the app again.",
    });
  }
  return new HostProxyTransportUnavailableError({
    message: cause.message,
    socketPath,
    remediation: "Ensure no other host-proxy session owns this app socket.",
  });
};

const tcpListenResult = (
  server: Server,
  paths: HostProxySessionPaths,
  options: Pick<HostProxyRunLandoSessionOptions, "hostGatewayName">,
): Effect.Effect<HostProxyListenResult, HostProxyTransportUnavailableError> => {
  const address = server.address() as AddressInfo | null;
  if (address === null) {
    return Effect.fail(
      new HostProxyTransportUnavailableError({
        message: "Host-proxy TCP bridge did not report a listening address.",
        socketPath: paths.stateDir,
        remediation: "Restart the app so Lando can recreate the host-proxy bridge.",
      }),
    );
  }
  const url = `http://127.0.0.1:${address.port}`;
  return Effect.succeed({
    socketOwned: true,
    url,
    containerUrl: `http://${options.hostGatewayName ?? "host.containers.internal"}:${address.port}`,
  });
};

const unixSocketUnavailable = (socketPath: string, cause: unknown): HostProxyTransportUnavailableError =>
  new HostProxyTransportUnavailableError({
    message: causeMessage(cause),
    socketPath,
    remediation:
      "Ensure the app run directory is owned by you, is not a symlink, and has mode 0700, and that its container directory has mode 0711.",
  });

export const closeListeningServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    const finish = (): void => resolve();
    try {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close(finish);
    } catch (cause) {
      if (!(cause instanceof Error)) {
        finish();
        return;
      }
      finish();
    }
  });

const lockDownUnixSocket = async (socketPath: string, chmodSocket: typeof chmod = chmod): Promise<void> => {
  await chmodSocket(socketPath, 0o666);
  // Yield so a concurrent unlink/replace is visible before we publish the session.
  await waitImmediate();
  const info = await lstat(socketPath);
  await verifyHostProxyContainerDirectory(dirname(socketPath));
  if (!info.isSocket() || (info.mode & 0o777) !== 0o666 || info.uid !== process.getuid?.()) {
    throw new Error(`Host-proxy socket at ${socketPath} is not an owned mode-0666 unix socket.`);
  }
};

const secureSocket = (
  server: Server,
  paths: HostProxySessionPaths,
  chmodSocket: typeof chmod,
): Effect.Effect<void, HostProxyTransportUnavailableError> => {
  if (paths.transport !== "unix-socket" || paths.socketPath === undefined) return Effect.void;
  const socketPath = paths.socketPath;
  return Effect.tryPromise({
    try: () => lockDownUnixSocket(socketPath, chmodSocket),
    catch: (cause) => unixSocketUnavailable(socketPath, cause),
  }).pipe(Effect.tapError(() => Effect.promise(() => closeListeningServer(server))));
};

export const listenHostProxyServer = Effect.fnUntraced(function* (
  server: Server,
  paths: HostProxySessionPaths,
  options: Pick<HostProxyRunLandoSessionOptions, "hostGatewayName">,
  chmodSocket: typeof chmod = chmod,
): Effect.fn.Return<HostProxyListenResult, HostProxySocketStaleError | HostProxyTransportUnavailableError> {
  if (paths.transport === "unix-socket" && paths.socketPath !== undefined) {
    const socketPath = paths.socketPath;
    yield* Effect.tryPromise({
      try: () => ensureHostProxyContainerDirectory(paths.stateDir),
      catch: (cause) => unixSocketUnavailable(socketPath, cause),
    });
  }
  return yield* Effect.callback<
    HostProxyListenResult,
    HostProxySocketStaleError | HostProxyTransportUnavailableError
  >((resume) => {
    let settled = false;
    const fail = (failure: HostProxySocketStaleError | HostProxyTransportUnavailableError): void => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(failure));
    };
    server.once("error", (cause) => {
      fail(listenFailure(cause, paths.socketPath ?? paths.stateDir));
    });
    const completeListen = (): void => {
      if (settled) return;
      settled = true;
      const listenResult =
        paths.transport === "tcp-host-gateway"
          ? tcpListenResult(server, paths, options)
          : Effect.succeed({ socketOwned: true });
      resume(listenResult.pipe(Effect.tap(secureSocket(server, paths, chmodSocket))));
    };
    if (paths.transport === "tcp-host-gateway") {
      server.listen(0, "127.0.0.1", completeListen);
    } else if (paths.socketPath !== undefined) {
      server.listen(paths.socketPath, completeListen);
    }
  });
});
