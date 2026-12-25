import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemErrorName } from "node:util";
import { displaySource } from "@lando/redaction/source-url";
import { mapFailures } from "@lando/sdk/command-result";
import type { ResolvedNetworkTrust } from "@lando/sdk/network-trust";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { type GitRun, credentialNetwork } from "./git-credentials.ts";
import { type GitTransportOptions, withGitTrust } from "./git-trust.ts";
import { gitRefCandidates, isLiteralGitRef } from "./ref.ts";
import { gitRepositorySelectors } from "./repository-request.ts";
import { GitTransportError, gitProcessFailure } from "./transport-error.ts";

export type GitHostAccessApproval = (input: {
  readonly url: string;
  readonly authentication: "ssh" | "https-challenge";
}) => Promise<void>;

export type GitInput = {
  readonly url: string;
  readonly ref?: string;
  readonly signal?: AbortSignal;
  readonly authorizeHostAccess?: GitHostAccessApproval;
};

/** Lets one run of host Git use the user's stored credentials for an HTTPS origin that challenged. */
type CredentialHelper = { readonly credentialHelper?: true };

export interface HostGitTransport {
  readonly resolve: (input: GitInput & CredentialHelper) => Promise<string | undefined>;
  readonly fetch: (
    input: GitInput & CredentialHelper & { readonly dest: string },
  ) => Promise<{ readonly commit: string }>;
}

export const requireLiteralRef = (input: GitInput): void => {
  if (input.ref !== undefined && !isLiteralGitRef(input.ref))
    throw new GitTransportError({
      message: `Invalid git ref: ${displaySource(input.ref)}`,
      source: displaySource(input.url),
      kind: "invalid-locator",
      remediation: "Choose a literal tag, branch, or full commit SHA.",
    });
};

/**
 * The protocols host Git may use for a URL: the one it names, plus `https` for an `http`
 * source a server upgrades. User or system Git config cannot widen them, and Git applies
 * the same list to redirects. Remote-helper syntax such as `ext::` names none and never
 * reaches Git.
 */
export const gitProtocols = (url: string): string | undefined => {
  const scheme = /^([a-z][a-z\d+.-]*):\/\//iu.exec(url)?.[1]?.toLowerCase();
  switch (scheme) {
    case undefined:
      break;
    case "http":
      return "http:https";
    case "https":
    case "ssh":
    case "git":
    case "file":
      return scheme;
    case "git+ssh":
    case "ssh+git":
      return "ssh";
    default:
      return undefined;
  }
  if (/^[a-z][a-z\d+.-]*::/iu.test(url)) return undefined;
  // Git reads `[user@]host:path` as SSH when the colon comes before any slash and is no drive letter.
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon > 0 && (slash < 0 || colon < slash) && !/^[a-z]:[\\/]/iu.test(url) ? "ssh" : "file";
};

/**
 * Host Git for SSH, scp-style, and local sources, and for HTTPS sources that need the
 * user's stored credentials. HTTP(S) requests use resolved Lando network trust.
 */
export const makeHostGitTransport = (
  runner: typeof ProcessRunner.Service,
  transportOptions: GitTransportOptions = { systemCaPems: () => [] },
): HostGitTransport => {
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
  const command = (input: GitInput): GitRun => {
    requireLiteralRef(input);
    const protocols = gitProtocols(input.url);
    if (protocols === undefined)
      throw new GitTransportError({
        message: "Lando does not fetch Git sources over this URL scheme.",
        source: displaySource(input.url),
        kind: "invalid-locator",
        remediation: "Use an HTTPS, SSH, or scp-style Git URL, or a local repository path.",
      });
    return async (args, projection) => {
      const result = await Effect.runPromise(
        runner
          .run({
            cmd: "git",
            args: [...(projection?.args ?? []), ...args],
            capture: true,
            unsetEnv: [...gitRepositorySelectors, ...(projection?.unsetEnv ?? [])],
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            env: {
              // Overrides every protocol.*.allow setting in user and system Git config.
              GIT_ALLOW_PROTOCOL: protocols,
              GIT_TERMINAL_PROMPT: "0",
              GIT_ASKPASS: "",
              SSH_ASKPASS: "",
              // Git Credential Manager may only return stored credentials, never open a sign-in window.
              GCM_INTERACTIVE: "never",
              GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
              ...projection?.env,
            },
          })
          .pipe(
            mapFailures((cause) =>
              cause._tag === "ProcessExecError" &&
              cause.errno !== undefined &&
              cause.errno < 0 &&
              getSystemErrorName(cause.errno) === "ENOENT"
                ? new GitTransportError({
                    kind: "missing-executable",
                    source: displaySource(input.url),
                    message: "Host Git is required for this source but was not found.",
                    remediation: "Install Git on the host and ensure it is on PATH, then retry.",
                  })
                : gitProcessFailure(
                    input.url,
                    projection?.redact?.(cause.message) ?? cause.message,
                    projection?.redact === undefined ? cause.remediation : undefined,
                  ),
            ),
          ),
        input.signal === undefined ? undefined : { signal: input.signal },
      );
      if (result.exitCode !== 0) {
        const message = result.stderr.trim() || `git failed with exit code ${result.exitCode}`;
        throw gitProcessFailure(input.url, projection?.redact?.(message) ?? message);
      }
      return result.stdout.trim();
    };
  };
  const verifySshRepository = async (input: GitInput, run: GitRun, local: readonly string[]) => {
    if (input.authorizeHostAccess === undefined || gitProtocols(input.url) !== "ssh") return;
    const expanded = await run([...local, "ls-remote", "--get-url", "--", input.url]);
    if (gitProtocols(expanded) !== "ssh")
      throw new GitTransportError({
        kind: "auth",
        source: displaySource(input.url),
        message: "Host Git rewrites this source to a different protocol.",
        remediation: "Use the repository's canonical SSH URL.",
      });
    if (expanded !== input.url) await input.authorizeHostAccess({ url: expanded, authentication: "ssh" });
  };
  return {
    resolve: async (input) => {
      const run = command(input);
      const ref = input.ref ?? "HEAD";
      const names = gitRefCandidates(ref);
      const patterns = names.flatMap((name) => [name, `${name}^{}`]);
      const args = ["ls-remote", "--", input.url, ...patterns];
      const output = await withGitTrust(input.url, options, async (projection) => {
        if (input.credentialHelper !== true) {
          if (input.authorizeHostAccess === undefined || gitProtocols(input.url) !== "ssh")
            return run(args, projection);
          const temp = await mkdtemp(join(tmpdir(), "lando-git-auth-"));
          try {
            const local = ["--git-dir", join(temp, ".git")];
            await run([...local, "init", "-q", "--template="]);
            await verifySshRepository(input, run, local);
            return await run([...local, ...args], projection);
          } finally {
            await rm(temp, { recursive: true, force: true });
          }
        }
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
        input.credentialHelper !== true ? ["-C", dest] : ["--git-dir", gitdir, "--work-tree", dest];
      if (input.credentialHelper !== true) await run(["init", "-q", "--template=", dest]);
      else {
        await mkdir(dest, { recursive: true, mode: 0o755 });
        await run([...location, "init", "-q", "--template="]);
      }
      const local = [...location, "-c", `core.hooksPath=${join(gitdir, "lando-no-hooks")}`];
      const args = ["fetch", "-q", "--depth", "1", "--no-tags", "--", url, ref ?? "HEAD"];
      if (input.credentialHelper !== true) await verifySshRepository(input, run, local);
      await withGitTrust(url, options, (projection) =>
        input.credentialHelper !== true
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
};
