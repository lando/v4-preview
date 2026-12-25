import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { makeWireResponse } from "./content-decoding.ts";

export interface DirectHttpInit {
  readonly method: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  readonly ca: ReadonlyArray<string> | undefined;
  readonly body?: RequestInit["body"] | undefined;
  readonly connectionAddress?: string;
  /** Invoked once the underlying TCP socket connects, before request bytes can reach a peer. */
  readonly onConnect?: (address: string | undefined) => void;
}

export type DirectHttpTransport = (url: URL, init: DirectHttpInit) => Promise<Response>;

/** Dial an explicit address while preserving the URL's Host, SNI, and certificate identity. */
export const directHttpRequest: DirectHttpTransport = (url, init) =>
  new Promise((resolve, reject) => {
    const identity = url.hostname.replace(/^\[|\]$/gu, "");
    const requestHeaders = new Headers(init.headers);
    if (init.connectionAddress !== undefined && !requestHeaders.has("host"))
      requestHeaders.set("host", url.host);
    let connected = false;
    let bodyStarted = false;
    const startBody = (): void => {
      if (bodyStarted) return;
      bodyStarted = true;
      if (init.body === undefined) {
        request.end();
        return;
      }
      const stream = new Response(init.body).body;
      if (stream === null) {
        request.end();
        return;
      }
      void (async () => {
        for await (const chunk of stream) {
          if (!request.write(chunk)) await new Promise<void>((resolve) => request.once("drain", resolve));
        }
        request.end();
      })().catch((error: unknown) =>
        request.destroy(error instanceof Error ? error : new Error(String(error))),
      );
    };
    const notifyConnected = (observedAddress?: string): void => {
      if (connected) return;
      connected = true;
      init.onConnect?.(observedAddress);
      startBody();
    };
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: init.method,
        headers: Object.fromEntries(requestHeaders),
        signal: init.signal,
        agent: false,
        ...(init.ca === undefined ? {} : { ca: [...init.ca] }),
        rejectUnauthorized: true,
        ...(init.connectionAddress === undefined
          ? {}
          : {
              hostname: init.connectionAddress,
              servername: isIP(identity) === 0 ? identity : "",
              checkServerIdentity: (
                _hostname: string,
                certificate: Parameters<typeof checkServerIdentity>[1],
              ) => checkServerIdentity(identity, certificate),
            }),
      },
      (incoming) => {
        notifyConnected(incoming.socket?.remoteAddress);
        const headers = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          const name = incoming.rawHeaders[index];
          const value = incoming.rawHeaders[index + 1];
          if (name !== undefined && value !== undefined) headers.append(name, value);
        }
        const status = incoming.statusCode ?? 500;
        if (init.method === "HEAD" || status === 204 || status === 205 || status === 304) {
          incoming.destroy();
          resolve(makeWireResponse(null, { status, headers, url: url.href }));
          return;
        }
        let finished = false;
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(controller) {
            incoming.pause();
            incoming.on("data", (chunk: Buffer) => {
              incoming.pause();
              controller.enqueue(new Uint8Array(chunk));
            });
            incoming.once("end", () => {
              if (finished) return;
              finished = true;
              controller.close();
            });
            incoming.once("error", (error: Error) => {
              if (finished) return;
              finished = true;
              controller.error(error);
            });
          },
          pull() {
            incoming.resume();
          },
          cancel() {
            finished = true;
            incoming.destroy();
            request.destroy();
          },
        });
        resolve(makeWireResponse(body, { status, headers, url: url.href }));
      },
    );
    request.once("socket", (socket) => {
      if (!socket.connecting) notifyConnected(socket.remoteAddress);
      else socket.once("connect", () => notifyConnected(socket.remoteAddress));
    });
    request.once("error", reject);
    // For bodyless requests, flush immediately so the socket begins connecting; for bodies, defer
    // reading `init.body` until the socket connects so a pre-connect refusal leaves streams intact.
    if (init.body === undefined) startBody();
    else request.flushHeaders();
  });

export interface PinnedDialInput {
  readonly method: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  readonly ca: ReadonlyArray<string> | undefined;
  readonly body?: RequestInit["body"] | undefined;
  readonly addresses: ReadonlyArray<string>;
}

export interface PinnedDialResult {
  readonly response: Response;
  readonly connectedAddress: string | undefined;
}

/**
 * Dial each validated address in order until one connects, preserving the URL's Host identity.
 * Only pre-connect failures advance to the next address; once a socket connects, failures are never
 * replayed onto another peer.
 */
export const dialPinnedAddresses = async (
  direct: DirectHttpTransport,
  url: URL,
  input: PinnedDialInput,
): Promise<PinnedDialResult> => {
  let lastError: unknown;
  for (const address of input.addresses) {
    input.signal.throwIfAborted();
    const headers = new Headers(input.headers);
    headers.set("host", url.host);
    let connected = false;
    let observedAddress: string | undefined;
    try {
      const response = await direct(url, {
        method: input.method,
        headers,
        signal: input.signal,
        ca: input.ca,
        body: input.body,
        connectionAddress: address,
        onConnect: (remoteAddress) => {
          connected = true;
          if (remoteAddress !== undefined && remoteAddress.length > 0) observedAddress = remoteAddress;
        },
      });
      return { response, connectedAddress: observedAddress };
    } catch (error) {
      input.signal.throwIfAborted();
      if (connected) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error(`No validated address available for ${url.hostname}`);
};
