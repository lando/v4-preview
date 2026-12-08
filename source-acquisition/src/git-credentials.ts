import { SourceAcquisitionError, displaySource } from "./errors.ts";
import type { GitNetworkProjection } from "./git-trust.ts";
import { httpsOrigin } from "./locator.ts";

export type GitRun = (args: readonly string[], projection?: GitNetworkProjection) => Promise<string>;

const credentialScope = (source: string, message: string) =>
  new SourceAcquisitionError({
    kind: "auth",
    source: displaySource(source),
    message,
    remediation:
      "Use the repository's canonical HTTPS URL without credentials, a query, or a fragment, or use its SSH URL.",
  });

/**
 * Run one authorized HTTPS network command through host Git with credential helpers,
 * pinned to the selected origin: no redirects, verified TLS, and no `insteadOf` rewrite
 * to another origin or protocol.
 */
export const credentialNetwork = async (
  input: { readonly url: string },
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
  if (httpsOrigin(expanded) !== httpsOrigin(input.url))
    throw credentialScope(input.url, "Host Git rewrites this source to a different origin or protocol.");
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
  return run([...local, ...args], scoped);
};
