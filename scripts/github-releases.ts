import { Schema } from "effect";
import type { ReleaseFetch } from "./pecl-release.ts";

type UpdateError = new (message: string) => Error;

export const githubRepository = (options: {
  readonly repository: string;
  readonly request: ReleaseFetch;
  readonly Failure: UpdateError;
  readonly token: string | undefined;
}) => {
  const { repository, request, Failure, token } = options;
  return async (path: string, accept = "application/vnd.github+json") => {
    const url = `https://api.github.com/repos/${repository}/${path}`;
    const headers = new Headers({ Accept: accept });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await request(url, { headers, redirect: "error" });
    if (!response.ok) {
      const hint =
        !token && (response.status === 403 || response.status === 429)
          ? "; set GITHUB_TOKEN or GH_TOKEN to authenticate GitHub API requests"
          : "";
      throw new Failure(`${url}: HTTP ${response.status}${hint}`);
    }
    return response;
  };
};

export type GitHubRepository = ReturnType<typeof githubRepository>;

export const scanGitHubReleases = async <Release>(
  github: GitHubRepository,
  decodePage: (body: unknown) => readonly Release[],
) => {
  const releases: Release[] = [];
  const size = 30;
  for (let page = 1; page <= 3; page += 1) {
    const batch = decodePage(await (await github(`releases?per_page=${size}&page=${page}`)).json());
    releases.push(...batch);
    if (batch.length < size) return { releases, full: false };
  }
  return { releases, full: true };
};

const CommitSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const RefObject = Schema.Struct({ type: Schema.Literals(["commit", "tag"]), sha: CommitSha });
const parseRef = Schema.decodeUnknownSync(Schema.Struct({ object: RefObject }));
const parseTag = Schema.decodeUnknownSync(Schema.Struct({ tag: Schema.String, object: RefObject }));

export const resolveGitHubReleaseCommit = async (
  github: GitHubRepository,
  tag: string,
  Failure: UpdateError,
) => {
  const { object } = parseRef(await (await github(`git/ref/tags/${encodeURIComponent(tag)}`)).json());
  if (object.type === "commit") return object.sha;
  const annotated = parseTag(await (await github(`git/tags/${object.sha}`)).json());
  if (annotated.tag !== tag || annotated.object.type !== "commit") {
    throw new Failure(`GitHub tag ${tag} does not identify a release commit.`);
  }
  return annotated.object.sha;
};
