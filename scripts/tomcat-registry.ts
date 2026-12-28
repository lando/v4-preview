import { Schema } from "effect";
import { openDockerHubRegistry } from "./docker-hub-registry.ts";
import { type TomcatMajor, TomcatUpdateError, sha256 } from "./tomcat-config.ts";

export type TomcatFetch = (url: string, init?: RequestInit) => Promise<Response>;
const asConfig = Schema.decodeUnknownOption(
  Schema.Struct({
    os: Schema.Literal("linux"),
    architecture: Schema.String,
    config: Schema.Struct({ Env: Schema.Array(Schema.String) }),
  }),
);
const Reference = Schema.Struct({
  object: Schema.Struct({
    sha: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{40}$/u))),
    type: Schema.Literals(["commit", "tag"]),
  }),
});
const Tag = Schema.Struct({ tag: Schema.String, object: Reference.fields.object });
const assertNever = (value: never): never => {
  throw new TomcatUpdateError(`Unexpected Apache reference type: ${String(value)}`);
};

export const tomcatFetch: TomcatFetch = (url, init) =>
  fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });

export const readTomcatResponse = async (response: Response, label: string): Promise<string> => {
  if (!response.ok) throw new TomcatUpdateError(`${label}: HTTP ${response.status}`);
  return response.text();
};

export const resolveTomcatImage = async (major: TomcatMajor, request: TomcatFetch) => {
  const registry = await openDockerHubRegistry(
    { repository: "library/tomcat", label: `Tomcat ${major}`, Error: TomcatUpdateError },
    request,
  );
  const index = await registry.readImageIndex(`${major}-jre21`);
  const environments = [];
  for (const { architecture, digest } of index.children) {
    const config = await registry.readImageConfig(digest, asConfig);
    if (config.architecture !== architecture)
      throw new TomcatUpdateError(`Tomcat ${major}: child architecture mismatch`);
    const env = (key: string) => {
      const values = config.config.Env.filter((entry) => entry.startsWith(`${key}=`));
      if (values.length !== 1) throw new TomcatUpdateError(`Tomcat ${major}: missing or duplicate ${key}`);
      return values[0]?.slice(key.length + 1) ?? "";
    };
    environments.push({
      version: env("TOMCAT_VERSION"),
      sha512: env("TOMCAT_SHA512"),
      home: env("CATALINA_HOME"),
    });
  }
  const first = environments[0];
  if (
    first === undefined ||
    !new RegExp(`^${major}\\.\\d+\\.\\d+$`, "u").test(first.version) ||
    !/^[a-f0-9]{128}$/u.test(first.sha512) ||
    first.home !== "/usr/local/tomcat" ||
    environments.some((env) => JSON.stringify(env) !== JSON.stringify(first))
  ) {
    throw new TomcatUpdateError(`Tomcat ${major}: platform version/distribution mismatch`);
  }
  const exact = await registry.readImageIndex(`${first.version}-jre21`);
  if (exact.digest !== index.digest)
    throw new TomcatUpdateError(`Tomcat ${major}: exact version tag does not match moving index`);
  return { version: first.version, indexDigest: index.digest };
};

export const resolveTomcatBaseline = async (version: string, request: TomcatFetch, githubToken?: string) => {
  // Unauthenticated GitHub API calls share a small per-IP limit that hosted runners exhaust.
  const github = async (path: string, mediaType: string, label: string) => {
    const headers = new Headers({ Accept: mediaType });
    if (githubToken !== undefined) headers.set("Authorization", `Bearer ${githubToken}`);
    const response = await request(`https://api.github.com/repos/apache/tomcat/${path}`, { headers });
    if (githubToken === undefined && (response.status === 403 || response.status === 429)) {
      throw new TomcatUpdateError(
        `${label}: HTTP ${response.status}; set GITHUB_TOKEN or GH_TOKEN to authenticate GitHub API requests`,
      );
    }
    return readTomcatResponse(response, label);
  };
  const git = async (path: string) =>
    JSON.parse(await github(`git/${path}`, "application/vnd.github+json", "Apache tag provenance"));
  const reference = Schema.decodeUnknownSync(Reference)(await git(`ref/tags/${version}`));
  let commit: string;
  switch (reference.object.type) {
    case "commit":
      commit = reference.object.sha;
      break;
    case "tag": {
      const tag = Schema.decodeUnknownSync(Tag)(await git(`tags/${reference.object.sha}`));
      if (tag.tag !== version) throw new TomcatUpdateError("Apache tag version mismatch");
      switch (tag.object.type) {
        case "commit":
          commit = tag.object.sha;
          break;
        case "tag":
          throw new TomcatUpdateError("Apache tag does not resolve to a commit");
        default:
          return assertNever(tag.object.type);
      }
      break;
    }
    default:
      return assertNever(reference.object.type);
  }
  const xml = await github(
    `contents/conf/server.xml?ref=${commit}`,
    "application/vnd.github.raw+json",
    "Apache server.xml",
  );
  return { upstreamCommit: commit, configSha256: sha256(xml), xml };
};
