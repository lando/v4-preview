import type { ProcessRunner } from "@lando/sdk/services";
import { SourceAcquisitionError, acquisitionError, displaySource } from "./errors.ts";
import { type GitInput, makeHostGitTransport, requireLiteralRef } from "./git-host.ts";
import type { GitHttpClient, makeBundledGitTransport } from "./git-http.ts";
import type { GitTransportOptions } from "./git-trust.ts";
import { httpsOrigin, isHttpGitUrl } from "./locator.ts";
import type { GitTransport } from "./types.ts";

export { makeHostGitTransport } from "./git-host.ts";
export type { GitHttpClient, GitHttpRequest, GitHttpRequestFn, GitHttpResponse } from "./git-http.ts";
export type { GitTransport } from "./types.ts";

type BundledGitTransport = ReturnType<typeof makeBundledGitTransport>;

/** HTTP(S) through Lando's bundled Git; host Git for everything else and for authorized credentials. */
export const makeGitTransport = (
  runner: typeof ProcessRunner.Service,
  options: GitTransportOptions & { readonly http?: GitHttpClient } = { systemCaPems: () => [] },
): GitTransport => {
  const host = makeHostGitTransport(runner, options);
  /** A same-origin challenge reaches host Git only for the HTTPS origin the caller authorized. */
  const overHttp = async <A>(
    input: GitInput,
    hostCredentialOrigin: string | undefined,
    anonymous: (bundled: BundledGitTransport) => Promise<A>,
    authenticated: (origin: string) => Promise<A>,
  ): Promise<A> => {
    if (options.http === undefined)
      throw new SourceAcquisitionError({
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
    if (origin === undefined || origin !== hostCredentialOrigin)
      throw new SourceAcquisitionError({
        kind: "auth",
        source: displaySource(input.url),
        message: "The Git server requires authentication.",
        remediation:
          "Lando fetches HTTPS Git sources without your Git credentials. Use the repository's SSH URL so host Git can sign in with your SSH keys.",
      });
    try {
      return await authenticated(origin);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      const failure = acquisitionError("fetch-failed", input.url, error);
      if (failure.kind !== "fetch-failed") throw failure;
      throw new SourceAcquisitionError({
        kind: "auth",
        source: failure.source,
        message: failure.message,
        remediation: failure.remediation,
      });
    }
  };
  return {
    resolve: async ({ hostCredentialOrigin, ...input }) => {
      requireLiteralRef(input);
      if (!isHttpGitUrl(input.url)) return host.resolve(input);
      return overHttp(
        input,
        hostCredentialOrigin,
        (bundled) => bundled.resolve(input),
        (origin) => host.resolve({ ...input, hostCredentialOrigin: origin }),
      );
    },
    fetch: async ({ hostCredentialOrigin, ...input }) => {
      requireLiteralRef(input);
      if (!isHttpGitUrl(input.url)) return host.fetch(input);
      return overHttp(
        input,
        hostCredentialOrigin,
        (bundled) => bundled.fetch(input),
        (origin) => host.fetch({ ...input, hostCredentialOrigin: origin }),
      );
    },
  };
};
