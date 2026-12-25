import * as fs from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { displaySource } from "@lando/redaction/source-url";
import * as git from "isomorphic-git";
import { checkoutGit } from "./git-checkout.ts";
import { gitRefCandidates } from "./ref.ts";
import { GitTransportError } from "./transport-error.ts";

/** Transport supplied by the owning runtime. One operation owns its response scope. */
export interface GitHttpRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}
export interface GitHttpResponse {
  readonly url: string;
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
}
export type GitHttpRequestFn = (request: GitHttpRequest) => Promise<GitHttpResponse>;
export type GitHttpClient = <A>(
  signal: AbortSignal | undefined,
  run: (request: GitHttpRequestFn) => Promise<A>,
) => Promise<A>;

/** A challenge at the requested origin; the caller still must authorize host credentials. */
export class GitHttpAuthenticationRequired extends Error {}

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const DISCOVERY_SUFFIX = "/info/refs";
const UPLOAD_SUFFIX = "/git-upload-pack";

const uploadUrl = (discovery: URL): string => {
  const upload = new URL(discovery);
  upload.pathname = upload.pathname.slice(0, -DISCOVERY_SUFFIX.length) + UPLOAD_SUFFIX;
  upload.search = "";
  return upload.href;
};

const CREDENTIAL_HEADERS = new Set(["authorization", "cookie"]);

const clientFor = (request: GitHttpRequestFn, signal?: AbortSignal): git.HttpClient => {
  let relocated: { readonly original: string; readonly canonical: string } | undefined;
  return {
    async request(input) {
      signal?.throwIfAborted();
      const method = input.method ?? "GET";
      if (method !== "GET" && method !== "POST") throw new Error("Unsupported Git HTTP method");
      let body: Uint8Array | undefined;
      if (input.body !== undefined) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of input.body) {
          signal?.throwIfAborted();
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) throw new Error("Git request exceeds the 8 MiB limit");
          chunks.push(chunk);
        }
        body = new Uint8Array(size);
        let at = 0;
        for (const chunk of chunks) {
          body.set(chunk, at);
          at += chunk.byteLength;
        }
      }
      let requested = new URL(input.url);
      let headers = input.headers ?? {};
      if (method === "POST" && requested.href === relocated?.original) {
        const canonical = new URL(relocated.canonical);
        // Like the HTTP client's own redirects, credentials never follow a move to another origin.
        if (canonical.origin !== requested.origin)
          headers = Object.fromEntries(
            Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())),
          );
        requested = canonical;
      }
      const response = await request({
        url: requested.href,
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
      if (response.statusCode === 401 || response.statusCode === 403) {
        const origin = URL.parse(input.url)?.origin;
        if (origin !== undefined && URL.parse(response.url)?.origin === origin)
          throw new GitHttpAuthenticationRequired("Git server requested authentication");
        throw new GitTransportError({
          kind: "auth",
          source: displaySource(input.url),
          message: "The authentication challenge did not come from the selected Git origin.",
          remediation: "Use the Git repository's canonical HTTPS URL and retry.",
        });
      }
      if (response.statusCode !== 200)
        throw new GitTransportError({
          kind: response.statusCode === 404 ? "not-found" : "fetch-failed",
          source: displaySource(input.url),
          message: `Git server returned HTTP ${response.statusCode}.`,
          remediation:
            response.statusCode === 404
              ? "Check the Git repository URL and its visibility."
              : "Check the source and server, then retry.",
          ...(TRANSIENT_STATUSES.has(response.statusCode) ? { transient: true } : {}),
        });
      const effective = URL.parse(response.url);
      // The Git library does not rebase upload-pack after redirected discovery. The HTTP
      // client already refused any hop that downgrades HTTPS.
      if (
        method === "GET" &&
        requested.pathname.endsWith(DISCOVERY_SUFFIX) &&
        effective !== null &&
        effective.search === requested.search &&
        effective.pathname.endsWith(DISCOVERY_SUFFIX)
      )
        relocated = { original: uploadUrl(requested), canonical: uploadUrl(effective) };
      return {
        ...response,
        body: (async function* () {
          for await (const chunk of response.body) {
            signal?.throwIfAborted();
            yield chunk;
          }
        })(),
      };
    },
  };
};

const safeGitFailure = (source: string, cause: unknown): GitTransportError =>
  cause instanceof GitTransportError
    ? new GitTransportError({
        kind: cause.kind,
        source: displaySource(source),
        message: displaySource(cause.message),
        remediation: displaySource(cause.remediation),
        ...(cause.expected === undefined ? {} : { expected: displaySource(cause.expected) }),
        ...(cause.actual === undefined ? {} : { actual: displaySource(cause.actual) }),
        ...(cause.transient === undefined ? {} : { transient: cause.transient }),
      })
    : new GitTransportError({
        kind: "fetch-failed",
        source: displaySource(source),
        message: "Git HTTP source acquisition failed.",
        remediation: "Check the source, network connection, and trust settings, then retry.",
      });

const gitHttpUrl = (source: string) => source.replace(/\/+$/u, "");

const findRef = async (http: git.HttpClient, url: string, ref: string) => {
  const refs = await git.listServerRefs({ http, url, peelTags: true });
  const names = gitRefCandidates(ref);
  const matches = refs.filter((entry) => names.includes(entry.ref));
  if (matches.length !== 1) return undefined;
  const found = matches[0];
  return found === undefined ? undefined : { ref: found.ref, commit: found.peeled ?? found.oid };
};

/** Smart HTTP acquisition without executing host Git. */
export const makeBundledGitTransport = (httpClient: GitHttpClient) => ({
  resolve: async (input: { readonly url: string; readonly ref?: string; readonly signal?: AbortSignal }) => {
    try {
      return await httpClient(input.signal, async (request) =>
        (
          await findRef(clientFor(request, input.signal), gitHttpUrl(input.url), input.ref ?? "HEAD")
        )?.commit.toLowerCase(),
      );
    } catch (error) {
      if (error instanceof GitHttpAuthenticationRequired || input.signal?.aborted) throw error;
      throw safeGitFailure(input.url, error);
    }
  },
  fetch: async (input: {
    readonly url: string;
    readonly ref?: string;
    readonly dest: string;
    readonly signal?: AbortSignal;
  }) => {
    let ownedGit = false;
    try {
      return await httpClient(input.signal, async (request) => {
        const http = clientFor(request, input.signal);
        const url = gitHttpUrl(input.url);
        const ref = input.ref ?? "HEAD";
        const exact = /^[a-f\d]{40}$/iu.test(ref);
        const selected = exact ? ref.toLowerCase() : ref;
        input.signal?.throwIfAborted();
        await mkdir(input.dest, { recursive: true, mode: 0o755 });
        try {
          await lstat(join(input.dest, ".git"));
          throw new Error("Destination already contains Git metadata");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        await git.init({ fs, dir: input.dest });
        ownedGit = true;
        await git.addRemote({ fs, dir: input.dest, remote: "origin", url });
        // One cache for the whole operation: checkout reads the pack fetch already indexed.
        const cache = {};
        const fetched = await git.fetch({
          fs,
          cache,
          http,
          dir: input.dest,
          remote: "origin",
          url,
          ref: selected,
          remoteRef: selected,
          singleBranch: true,
          depth: 1,
          tags: false,
        });
        if (fetched.fetchHead === null) throw new Error("Git remote has no commits");
        const commit = (
          await git.readCommit({ fs, cache, dir: input.dest, oid: fetched.fetchHead })
        ).oid.toLowerCase();
        if (exact && commit !== ref.toLowerCase())
          throw new GitTransportError({
            kind: "fetch-failed",
            source: displaySource(input.url),
            message: "Git remote returned a different commit.",
            remediation: "Fetch the exact requested full commit SHA.",
            expected: ref.toLowerCase(),
            actual: commit,
          });
        input.signal?.throwIfAborted();
        await checkoutGit(input.dest, commit, {
          cache,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        await rm(join(input.dest, ".git"), { recursive: true, force: true });
        input.signal?.throwIfAborted();
        return { commit };
      });
    } catch (error) {
      if (error instanceof GitHttpAuthenticationRequired) {
        if (ownedGit) await rm(join(input.dest, ".git"), { recursive: true, force: true });
        throw error;
      }
      if (input.signal?.aborted) throw error;
      throw safeGitFailure(input.url, error);
    }
  },
});
