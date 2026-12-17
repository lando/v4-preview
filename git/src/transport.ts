import { displaySource } from "@lando/redaction/source-url";
import type { ProcessRunner } from "@lando/sdk/services";
import {
  type GitHostAccessApproval,
  type GitInput,
  gitProtocols,
  makeHostGitTransport,
  requireLiteralRef,
} from "./git-host.ts";
import type { GitHttpClient, makeBundledGitTransport } from "./git-http.ts";
import type { GitTransportOptions } from "./git-trust.ts";
import { httpsOrigin, isHttpGitUrl } from "./git-url.ts";
import { GitTransportError } from "./transport-error.ts";

export { type GitHostAccessApproval, makeHostGitTransport } from "./git-host.ts";
export type { GitHttpClient, GitHttpRequest } from "./git-http.ts";
export interface GitTransport {
  readonly resolve?: (input: GitInput) => Promise<string | undefined>;
  readonly fetch: (input: GitInput & { readonly dest: string }) => Promise<{ readonly commit: string }>;
}

type BundledGitTransport = ReturnType<typeof makeBundledGitTransport>;

/**
 * HTTP(S) through Lando's bundled Git; host Git for everything else, and for an HTTPS
 * source whose origin challenges for credentials.
 */
export const makeGitTransport = (
  runner: typeof ProcessRunner.Service,
  options: GitTransportOptions & {
    readonly http?: GitHttpClient;
    /** Project callers authorize this before host Git can read Git or SSH configuration. */
    readonly authorizeHostAccess?: GitHostAccessApproval;
  } = { systemCaPems: () => [] },
): GitTransport => {
  const host = makeHostGitTransport(runner, options);
  const withHostApproval = async <A>(
    input: GitInput,
    authentication: "ssh" | "https-challenge",
    use: () => Promise<A>,
  ): Promise<A> => {
    if (authentication === "https-challenge" || gitProtocols(input.url) === "ssh") {
      const request = { url: input.url, authentication };
      await options.authorizeHostAccess?.(request);
      await input.authorizeHostAccess?.(request);
    }
    return use();
  };
  const overHttp = async <A>(
    input: GitInput,
    anonymous: (bundled: BundledGitTransport) => Promise<A>,
    authenticated: () => Promise<A>,
  ): Promise<A> => {
    if (options.http === undefined)
      throw new GitTransportError({
        kind: "fetch-failed",
        source: displaySource(input.url),
        message: "Lando's bundled Git HTTP client is unavailable.",
        remediation: "Provide the bundled Git HTTP client to this Git transport.",
      });
    const { GitHttpAuthenticationRequired, makeBundledGitTransport } = await import("./git-http.ts");
    try {
      return await anonymous(makeBundledGitTransport(options.http));
    } catch (error) {
      if (!(error instanceof GitHttpAuthenticationRequired) || input.signal?.aborted) throw error;
    }
    const origin = httpsOrigin(input.url);
    if (origin === undefined)
      throw new GitTransportError({
        kind: "auth",
        source: displaySource(input.url),
        message: "The Git server requires authentication over plain HTTP.",
        remediation: "Use the repository's HTTPS or SSH URL so Git can sign in without exposing credentials.",
      });
    try {
      return await withHostApproval(input, "https-challenge", authenticated);
    } catch (error) {
      if (
        input.signal?.aborted ||
        !(error instanceof GitTransportError) ||
        error.kind !== "missing-executable"
      )
        throw error;
      throw new GitTransportError({
        kind: "missing-executable",
        source: error.source,
        message: `${origin} requires authentication, and Lando needs host Git to use your stored Git credentials.`,
        remediation:
          "Install Git on the host and ensure it is on PATH, then retry, or use the repository's SSH URL.",
      });
    }
  };
  return {
    resolve: async (input) => {
      requireLiteralRef(input);
      if (!isHttpGitUrl(input.url)) return withHostApproval(input, "ssh", () => host.resolve(input));
      return overHttp(
        input,
        (bundled) => bundled.resolve(input),
        () => host.resolve({ ...input, credentialHelper: true }),
      );
    },
    fetch: async (input) => {
      requireLiteralRef(input);
      if (!isHttpGitUrl(input.url)) return withHostApproval(input, "ssh", () => host.fetch(input));
      return overHttp(
        input,
        (bundled) => bundled.fetch(input),
        () => host.fetch({ ...input, credentialHelper: true }),
      );
    },
  };
};
