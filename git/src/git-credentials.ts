import { displaySource } from "@lando/redaction/source-url";
import type { GitInput } from "./git-host.ts";
import type { GitNetworkProjection } from "./git-trust.ts";
import { httpsOrigin } from "./git-url.ts";
import { GitTransportError } from "./transport-error.ts";

export type GitRun = (args: readonly string[], projection?: GitNetworkProjection) => Promise<string>;

const credentialScope = (source: string, message: string) =>
  new GitTransportError({
    kind: "auth",
    source: displaySource(source),
    message,
    remediation:
      "Use the repository's canonical HTTPS URL without credentials, a query, or a fragment, or use its SSH URL.",
  });

const bare = (host: string) => host.replace(/^\[(.*)\]$/u, "$1").toLowerCase();

/** The host of an SSH or scp-style (`[user@]host:path`) Git URL. */
const sshHost = (url: string): string | undefined => {
  if (/^(?:ssh|git\+ssh|ssh\+git):\/\//iu.test(url)) {
    const parsed = URL.parse(url.replace(/^[^:]+:/u, "ssh:"));
    return parsed === null ? undefined : bare(parsed.hostname);
  }
  if (url.includes("://")) return undefined;
  const address = url.slice(url.lastIndexOf("@", url.indexOf(":")) + 1);
  const end = address.startsWith("[") ? address.indexOf("]") + 1 : address.indexOf(":");
  if (end <= 0 || address[end] !== ":" || address.slice(0, end).includes("/")) return undefined;
  return bare(address.slice(0, end));
};

/**
 * Run one HTTPS network command through host Git with the user's stored credentials,
 * pinned to the origin that challenged: no redirects, verified TLS, and no `insteadOf`
 * rewrite to another origin or protocol. A rewrite to SSH on the same host is the user's
 * own way of signing in there, so it runs over SSH with their keys.
 */
export const credentialNetwork = async (
  input: GitInput,
  run: GitRun,
  local: readonly string[],
  args: readonly string[],
  projection: GitNetworkProjection,
): Promise<string> => {
  const guarded = {
    ...projection,
    args: [...projection.args, "-c", "http.followRedirects=false", "-c", "http.sslVerify=true"],
  };
  // --get-url evaluates insteadOf without opening a connection or invoking a helper.
  const expanded = await run([...local, "ls-remote", "--get-url", "--", input.url], guarded);
  if (sshHost(expanded) === bare(new URL(input.url).hostname)) {
    await input.authorizeHostAccess?.({ url: expanded, authentication: "ssh" });
    return run([...local, ...args], { args: [], env: { GIT_ALLOW_PROTOCOL: "ssh" } });
  }
  if (httpsOrigin(expanded) !== httpsOrigin(input.url))
    throw credentialScope(input.url, "Host Git rewrites this source to a different origin or protocol.");
  if (expanded !== input.url)
    await input.authorizeHostAccess?.({ url: expanded, authentication: "https-challenge" });
  const scopedSettings = [
    "followRedirects=false",
    "sslVerify=true",
    ...projection.args.flatMap((arg) =>
      /^http\.(?:proxy|sslCAInfo|sslCAPath|schannelUseSSLCAInfo)=/u.test(arg) ? [arg.slice(5)] : [],
    ),
  ];
  const pem = scopedSettings.find((setting) => setting.startsWith("sslCAInfo="))?.slice("sslCAInfo=".length);
  const urlKeys = [
    ...new Set(
      [input.url, expanded].flatMap((value) => {
        const url = new URL(value);
        if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
          throw credentialScope(input.url, "Host Git credential fallback requires a plain HTTPS Git URL.");
        return scopedSettings.map((setting) => `http.${url.href}.${setting}`);
      }),
    ),
  ];
  const scoped = {
    ...guarded,
    args: [...guarded.args, ...urlKeys.flatMap((key) => ["-c", key])],
    env: { ...guarded.env, ...(pem === undefined ? {} : { GIT_SSL_CAINFO: pem }) },
    // Git skips certificate checks whenever this is set, whatever its value or http.sslVerify.
    unsetEnv: ["GIT_SSL_NO_VERIFY"],
  };
  for (const url of new Set([input.url, expanded])) {
    const redirects = await run([...local, "config", "--get-urlmatch", "http.followRedirects", url], scoped);
    if (redirects !== "false")
      throw credentialScope(input.url, "Host Git could not disable redirects for this source.");
  }
  try {
    return await run([...local, ...args], scoped);
  } catch (error) {
    if (!(error instanceof GitTransportError) || error.kind !== "auth") throw error;
    const origin = httpsOrigin(input.url);
    throw new GitTransportError({
      kind: "auth",
      source: error.source,
      message: `${origin} requires authentication, and Git found no working stored credentials for it. Git reported: ${error.message}`,
      remediation: `Store credentials for ${origin} in your Git credential helper (for GitHub, run \`gh auth login\` and \`gh auth setup-git\`), then retry, or use the repository's SSH URL.`,
    });
  }
};
