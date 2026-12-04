import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import type { ResolvedNetworkTrust } from "@lando/sdk/network-trust";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { SourceAcquisitionError, acquisitionError, displaySource } from "./errors.ts";
import type { GitHttpClient } from "./git-http.ts";
import { type GitNetworkProjection, type GitTransportOptions, withGitTrust } from "./git-trust.ts";
import { isLiteralGitRef } from "./locator.ts";
import type { GitTransport } from "./types.ts";

export type { GitHttpClient, GitHttpRequest, GitHttpRequestFn, GitHttpResponse } from "./git-http.ts";
export type { GitTransport } from "./types.ts";

/** HTTP(S) uses resolved Lando trust; SSH/scp URLs use SSH configuration unchanged. */
const createGitTransport = (
  runner: typeof ProcessRunner.Service,
  transportOptions: GitTransportOptions & { readonly http?: GitHttpClient },
  testHostOnly: boolean,
): GitTransport => {
  // One resolution per transport: ls-remote and fetch for the same acquisition share it.
  let trust: Promise<ResolvedNetworkTrust | undefined> | undefined;
  const resolveTrust = transportOptions.trust;
  const options: GitTransportOptions =
    typeof resolveTrust === "function"
      ? {
          ...transportOptions,
          trust: () => {
            trust ??= resolveTrust().catch((cause: unknown) => {
              trust = undefined;
              throw cause;
            });
            return trust;
          },
        }
      : transportOptions;
  const command = (input: { readonly url: string; readonly ref?: string; readonly signal?: AbortSignal }) => {
    if (input.ref !== undefined && !isLiteralGitRef(input.ref))
      throw new SourceAcquisitionError({
        message: `Invalid git ref: ${displaySource(input.ref)}`,
        source: displaySource(input.url),
        kind: "invalid-locator",
        remediation: "Choose a literal tag, branch, or full commit SHA.",
      });
    return async (args: readonly string[], projection?: GitNetworkProjection): Promise<string> => {
      const result = await Effect.runPromise(
        runner
          .run({
            cmd: "git",
            args: [...(projection?.args ?? []), ...args],
            capture: true,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            env: {
              GIT_TERMINAL_PROMPT: "0",
              GIT_ASKPASS: "",
              SSH_ASKPASS: "",
              GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
              ...projection?.env,
            },
          })
          .pipe(
            mapFailures((cause) =>
              ("errno" in cause && cause.errno === -2) ||
              ("cause" in cause &&
                typeof cause.cause === "object" &&
                cause.cause !== null &&
                "code" in cause.cause &&
                cause.cause.code === "ENOENT")
                ? new SourceAcquisitionError({
                    kind: "missing-executable",
                    source: displaySource(input.url),
                    message: "Host Git is required for this source but was not found.",
                    remediation: "Install Git on the host and ensure it is on PATH, then retry.",
                  })
                : acquisitionError(
                    "fetch-failed",
                    input.url,
                    projection?.redact === undefined ? cause : projection.redact(cause.message),
                  ),
            ),
          ),
        input.signal === undefined ? undefined : { signal: input.signal },
      );
      if (result.exitCode !== 0) {
        const message = result.stderr.trim() || `git failed with exit code ${result.exitCode}`;
        throw acquisitionError("fetch-failed", input.url, projection?.redact?.(message) ?? message);
      }
      return result.stdout.trim();
    };
  };
  const httpsOrigin = (source: string): string | undefined => {
    const url = URL.parse(source);
    return url === null || url.protocol !== "https:" ? undefined : url.origin;
  };
  const authDenied = (source: string, message: string) =>
    new SourceAcquisitionError({
      kind: "auth",
      source: displaySource(source),
      message,
      remediation:
        "For a directly selected HTTPS recipe, use --git-credential-helper if you trust the origin. For automatic sources, use an available public or SSH Git URL.",
    });
  const requireCredentialOrigin = (input: {
    readonly url: string;
    readonly hostCredentialOrigin?: string;
  }): void => {
    const origin = httpsOrigin(input.url);
    if (origin === undefined || origin !== input.hostCredentialOrigin)
      throw authDenied(input.url, "Automatic Git HTTP sources do not use host credential helpers.");
  };
  const credentialNetwork = async (
    input: { readonly url: string },
    run: ReturnType<typeof command>,
    local: readonly string[],
    args: readonly string[],
    projection: GitNetworkProjection,
  ): Promise<string> => {
    const guarded = {
      ...projection,
      args: [
        ...projection.args,
        "-c",
        "http.followRedirects=false",
        "-c",
        "http.sslVerify=true",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
      ],
    };
    // --get-url evaluates insteadOf without opening a connection or invoking a helper.
    const expanded = await run([...local, "ls-remote", "--get-url", "--", input.url], guarded);
    if (httpsOrigin(expanded) !== httpsOrigin(input.url))
      throw authDenied(input.url, "Host Git rewrites this source to a different origin or protocol.");
    const scopedSettings = [
      "followRedirects=false",
      "sslVerify=true",
      ...projection.args.flatMap((arg) =>
        /^http\.(?:proxy|sslCAInfo|sslCAPath|schannelUseSSLCAInfo)=/u.test(arg) ? [arg.slice(5)] : [],
      ),
    ];
    const pem = scopedSettings
      .find((setting) => setting.startsWith("sslCAInfo="))
      ?.slice("sslCAInfo=".length);
    const urlKeys = [
      ...new Set(
        [input.url, expanded].flatMap((value) => {
          const url = new URL(value);
          if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
            throw authDenied(input.url, "Host Git credential fallback requires a plain HTTPS Git URL.");
          return scopedSettings.map((setting) => `http.${url.href}.${setting}`);
        }),
      ),
    ];
    const scoped = {
      ...guarded,
      args: [...guarded.args, ...urlKeys.flatMap((key) => ["-c", key])],
      env: { ...guarded.env, GIT_SSL_NO_VERIFY: "0", ...(pem === undefined ? {} : { GIT_SSL_CAINFO: pem }) },
    };
    for (const url of new Set([input.url, expanded])) {
      const redirects = await run(
        [...local, "config", "--get-urlmatch", "http.followRedirects", url],
        scoped,
      );
      if (redirects !== "false")
        throw authDenied(input.url, "Host Git could not disable redirects for this source.");
    }
    return run([...local, ...args], scoped);
  };
  const host: GitTransport = {
    resolve: async (input) => {
      const run = command(input);
      const ref = input.ref ?? "HEAD";
      const names =
        ref === "HEAD" || ref.startsWith("refs/") ? [ref] : [`refs/tags/${ref}`, `refs/heads/${ref}`];
      const patterns = names.flatMap((name) => [name, `${name}^{}`]);
      const args = ["ls-remote", "--", input.url, ...patterns];
      const output = await withGitTrust(input.url, options, async (projection) => {
        if (input.hostCredentialOrigin === undefined) return run(args, projection);
        const temp = await mkdtemp(join(tmpdir(), "lando-git-auth-"));
        try {
          // Scope config discovery to this operation, not the caller's current project.
          const gitdir = join(temp, ".git");
          await run(["--git-dir", gitdir, "init", "-q", "--template="]);
          return await credentialNetwork(input, run, ["--git-dir", gitdir], args, projection);
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      });
      const refs = new Map<string, string>();
      for (const line of output.split("\n")) {
        const match = /^([a-f\d]{40})\s+(\S+)$/iu.exec(line);
        if (match?.[1] !== undefined && match[2] !== undefined) refs.set(match[2], match[1].toLowerCase());
      }
      // A short name shared by a branch and tag is left to fetch's DWIM rules.
      const [name, other] = names.filter((name) => refs.has(name));
      if (name === undefined || other !== undefined) return undefined;
      return refs.get(`${name}^{}`) ?? refs.get(name);
    },
    fetch: async (input) => {
      const run = command(input);
      const { url, ref, dest } = input;
      const gitdir = join(dest, ".git");
      const location =
        input.hostCredentialOrigin === undefined ? ["-C", dest] : ["--git-dir", gitdir, "--work-tree", dest];
      if (input.hostCredentialOrigin === undefined) await run(["init", "-q", "--template=", dest]);
      else {
        await mkdir(dest, { recursive: true });
        await run([...location, "init", "-q", "--template="]);
      }
      const local = [...location, "-c", `core.hooksPath=${join(gitdir, "lando-no-hooks")}`];
      const args = ["fetch", "-q", "--depth", "1", "--no-tags", "--", url, ref ?? "HEAD"];
      await withGitTrust(url, options, (projection) =>
        input.hostCredentialOrigin === undefined
          ? run([...local, ...args], projection)
          : credentialNetwork(input, run, local, args, projection),
      );
      await mkdir(join(dest, ".git", "info"), { recursive: true });
      await writeFile(
        join(dest, ".git", "info", "attributes"),
        "* -text -filter -ident !eol !working-tree-encoding\n",
      );
      await run([
        ...local,
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.eol=lf",
        "checkout",
        "-q",
        "--detach",
        "FETCH_HEAD",
      ]);
      const commit = await run([...location, "rev-parse", "HEAD"]);
      await rm(join(dest, ".git"), { recursive: true, force: true });
      return { commit };
    },
  };
  const authenticatedHost = async <A>(
    input: { readonly url: string; readonly signal?: AbortSignal },
    run: () => Promise<A>,
  ): Promise<A> => {
    try {
      return await run();
    } catch (error) {
      if (input.signal?.aborted) throw error;
      const failure = acquisitionError("fetch-failed", input.url, error);
      if (failure.kind !== "missing-executable" && failure.kind !== "fetch-failed") throw failure;
      throw new SourceAcquisitionError({
        kind: "auth",
        source: failure.source,
        message: failure.message,
        remediation: failure.remediation,
      });
    }
  };
  if (testHostOnly) return host;
  const missingHttp = (url: string) => authDenied(url, "Lando's bundled Git HTTP client is unavailable.");
  return {
    resolve: async (input) => {
      command(input);
      if (!/^https?:\/\//iu.test(input.url))
        return host.resolve?.({
          url: input.url,
          ...(input.ref === undefined ? {} : { ref: input.ref }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      if (transportOptions.http === undefined) throw missingHttp(input.url);
      const { GitHttpAuthenticationRequired, makeBundledGitTransport } = await import("./git-http.ts");
      try {
        return await makeBundledGitTransport(transportOptions.http).resolve(input);
      } catch (error) {
        if (!(error instanceof GitHttpAuthenticationRequired) || input.signal?.aborted) throw error;
        requireCredentialOrigin(input);
        return authenticatedHost(input, () => host.resolve?.(input) ?? Promise.resolve(undefined));
      }
    },
    fetch: async (input) => {
      command(input);
      if (!/^https?:\/\//iu.test(input.url))
        return host.fetch({
          url: input.url,
          dest: input.dest,
          ...(input.ref === undefined ? {} : { ref: input.ref }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      if (transportOptions.http === undefined) throw missingHttp(input.url);
      const { GitHttpAuthenticationRequired, makeBundledGitTransport } = await import("./git-http.ts");
      try {
        return await makeBundledGitTransport(transportOptions.http).fetch(input);
      } catch (error) {
        if (!(error instanceof GitHttpAuthenticationRequired) || input.signal?.aborted) throw error;
        requireCredentialOrigin(input);
        return authenticatedHost(input, () => host.fetch(input));
      }
    },
  };
};

export const makeGitTransport = (
  runner: typeof ProcessRunner.Service,
  options: GitTransportOptions & { readonly http?: GitHttpClient } = { systemCaPems: () => [] },
): GitTransport => createGitTransport(runner, options, false);

/** Fixture entry point for native Git trust and checkout tests, not for production acquisition. */
export const makeHostGitTransportForTest = (
  runner: typeof ProcessRunner.Service,
  options: GitTransportOptions = { systemCaPems: () => [] },
): GitTransport => createGitTransport(runner, options, true);
