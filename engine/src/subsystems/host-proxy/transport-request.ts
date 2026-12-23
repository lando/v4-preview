import type { IncomingMessage } from "node:http";

import { type HostProxyAuthenticationError, errnoCode } from "@lando/sdk/errors";

import type { HandlerOptions } from "./transport-handler-options.ts";
import { HOST_PROXY_MAX_FRAME_BYTES, authError } from "./transport-protocol.ts";

export interface HostProxyMessageHeaders {
  readonly sessionId: string;
  readonly appId: string;
  readonly token: string;
  readonly callerService: string;
  readonly depth: number;
}

export const headerValue = (request: IncomingMessage, name: string): string => {
  const value = request.headers[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
};

type RequestBody =
  | { readonly outcome: "complete"; readonly text: string }
  /** The peer went away before it sent the whole body. */
  | { readonly outcome: "cancelled" }
  /** Lando refused the body (too slow or too large), or its framing was malformed. */
  | { readonly outcome: "invalid" };

/** Socket error codes that mean the peer went away, not that it sent bad framing. */
const HANGUP_CODES: ReadonlySet<string | undefined> = new Set(["HPE_INVALID_EOF_STATE", "ECONNRESET"]);

export const bodyText = (
  request: IncomingMessage,
  timeoutMs: number,
  maxBytes = HOST_PROXY_MAX_FRAME_BYTES,
): Promise<RequestBody> =>
  new Promise((resolve) => {
    let body = "";
    let bytes = 0;
    let socketErrorCode: string | undefined;
    const socket = request.socket;
    const settle = (result: RequestBody): void => {
      clearTimeout(timeout);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("close", onClose);
      socket.off("error", onSocketError);
      resolve(result);
    };
    const onData = (chunk: string): void => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) settle({ outcome: "invalid" });
      else body += chunk;
    };
    const onEnd = (): void => settle({ outcome: "complete", text: body });
    const onSocketError = (cause: Error): void => {
      socketErrorCode = errnoCode(cause);
    };
    // A malformed body also aborts the request, so only the socket error tells it from a hangup.
    // The request closes after that error is known, whatever order the other events arrive in.
    const onClose = (): void =>
      settle({ outcome: HANGUP_CODES.has(socketErrorCode) ? "cancelled" : "invalid" });
    // Settle without destroying the socket: the caller still gets a 400 and `Connection: close`
    // instead of a connection reset.
    const timeout = setTimeout(() => settle({ outcome: "invalid" }), timeoutMs);
    request.setEncoding("utf8");
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("close", onClose);
    socket.on("error", onSocketError);
  });

export const messageHeaders = (
  request: IncomingMessage,
  options: Pick<HandlerOptions, "callerService">,
): HostProxyMessageHeaders => {
  const authorization = headerValue(request, "authorization");
  const bearerPrefix = "Bearer ";
  const depth = Number(headerValue(request, "x-lando-host-proxy-depth") || "0");
  return {
    sessionId: headerValue(request, "x-lando-host-proxy-session"),
    appId: headerValue(request, "x-lando-host-proxy-app"),
    token: authorization.startsWith(bearerPrefix) ? authorization.slice(bearerPrefix.length) : "",
    callerService: headerValue(request, "x-lando-host-proxy-caller") || options.callerService,
    depth,
  };
};

export const controlToken = (request: IncomingMessage): string =>
  headerValue(request, "x-lando-host-proxy-control");

export const authenticationFailure = (
  headers: HostProxyMessageHeaders,
  session: HandlerOptions["session"],
): HostProxyAuthenticationError | undefined => {
  if (headers.token.length === 0) return authError("missing");
  if (headers.appId !== session.appId) return authError("cross-app");
  if (headers.sessionId !== session.sessionId || headers.token !== session.token) return authError("stale");
  return undefined;
};
