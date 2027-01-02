import { join, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { createGitBundle, quarantineGitBundle } from "./bundle.ts";
import { independentCommits, recentCommits, revisions, unpreservedCommits } from "./commits.ts";
import { isShallowRepository } from "./incomplete-history.ts";
import { type InertGitHost, gitLines, gitOutput } from "./inert-git.ts";
import { namedCommits } from "./named-commits.ts";
import { isPlainRefName } from "./ref.ts";
import { type WorkspaceRefMove, readWorkspaceRef, setWorkspaceRefs } from "./ref-mutation.ts";
import { GitRepositoryError } from "./repository-error.ts";
import { type GitWorktreePin, pinnedGit, resolveCommit } from "./worktree-pin.ts";

type FetchInput = {
  readonly host: InertGitHost;
  readonly workspace: GitWorktreePin;
  readonly project: GitWorktreePin;
  /** The project's ref for the workspace's `HEAD`. Other commits go to `<ref>.<commit>`. */
  readonly ref: string;
  /** The commit the workspace was created from. */
  readonly base: string;
};

type KeptCommit = { readonly name: string; readonly commit: string; readonly ref: string };

const refAttempts = 5;
const maxTips = 64;
const maxHave = 64;
const maxBytes = Number.MAX_SAFE_INTEGER;

const gitDetail = / (?:fatal|error|warning): (.+)$/su;

/** Say which repository an error is about, and in which file an object that Lando may not read is. */
const inRepository = (side: "project" | "workspace", { commonDir }: GitWorktreePin) =>
  mapFailures((error: GitRepositoryError) => {
    const message = error.message.replace(
      /loose object ([0-9a-f]{2})([0-9a-f]{38,62})(?=: )/u,
      (_, folder: string, file: string) => join(commonDir, "objects", folder, file),
    );
    // A full disk can be the one that holds Lando's own files.
    const named =
      error.reason === "git-failed" && gitDetail.test(message) && !/no space left|quota/iu.test(message);
    return new GitRepositoryError({
      ...error,
      side,
      message: named ? `In the ${side}'s repository: ${message}` : message,
    });
  });

/** Bring commits in one transfer and publish their refs together. All of them come, or none. */
const bringCommits = Effect.fnUntraced(function* (
  { host, workspace, project }: FetchInput,
  moves: readonly [WorkspaceRefMove, ...WorkspaceRefMove[]],
  have: readonly string[],
) {
  const [first, ...others] = moves;
  const commits = [first.commit, ...others.map(({ commit }) => commit)] as const;
  const transfer = (have: readonly string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* createGitBundle(host, workspace, { commits, have, maxBytes }).pipe(
          inRepository("workspace", workspace),
        );
        if (sent.transfer === "none") {
          yield* setWorkspaceRefs(host, project, moves).pipe(inRepository("project", project));
          return undefined;
        }
        const { path, bytes, sha256 } = sent;
        const received = yield* quarantineGitBundle({
          host,
          pin: project,
          bundle: Bun.file(path).stream(),
          commits,
          sha256,
          maxBytes,
          maxExpandedBytes: maxBytes,
        }).pipe(inRepository("project", project));
        yield* received.import(moves).pipe(inRepository("project", project));
        return { bytes, sha256 };
      }),
    );
  return yield* transfer(have).pipe(
    // The project can lack history or files behind a commit it offered.
    Effect.catchIf(
      ({ reason }) => reason === "base-missing" || reason === "commit-missing",
      () => transfer([]),
    ),
  );
});

/** What an error says, without paths of this host. */
const explain = ({ workspace, project }: FetchInput, { message }: GitRepositoryError) => {
  const text = [workspace, project]
    .flatMap(({ commonDir }) => [commonDir, commonDir.split(sep).join("/")])
    // Git for Windows can write a slash after a folder with backslashes.
    .flatMap((folder) => [`${folder}${sep}`, `${folder}/`])
    .reduce((text, path) => text.replaceAll(path, ""), message);
  return { text, detail: gitDetail.exec(text)?.[1] };
};

const lostPart = (side: GitRepositoryError["side"], detail: string | undefined) =>
  `The ${side} has lost part of it${detail === undefined ? "." : `: ${detail}`}`;

/** Why this commit alone cannot come, or undefined when the error is not about one commit. */
const commitProblem = (input: FetchInput, error: GitRepositoryError) => {
  const { text, detail } = explain(input, error);
  switch (error.reason) {
    case "invalid-bundle":
      return detail === undefined ? text : `Git rejects it: ${detail}`;
    case "base-missing":
    case "commit-missing":
    case "incomplete-history":
      return lostPart(error.side, detail);
    case "ref-conflict":
      return `${text} Check what that ref keeps in the project before resolving the conflict.`;
    default:
      return undefined;
  }
};

/** Bring other commits than `HEAD`, or answer why one of them cannot come. */
const bringTips = (
  input: FetchInput,
  tips: readonly [KeptCommit, ...KeptCommit[]],
  have: readonly string[],
) => {
  const [first, ...others] = tips;
  const create = ({ ref, commit }: KeptCommit) => ({ ref, commit, expected: undefined });
  return bringCommits(input, [create(first), ...others.map(create)], have).pipe(
    Effect.as(undefined),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const problem = commitProblem(input, error);
        if (problem === undefined) return yield* error;
        const { refs } = yield* pinnedGit(input.host, input.workspace);
        // No commit can leave a shallow workspace, and one command completes it.
        if (error.reason === "incomplete-history" && (yield* isShallowRepository(refs))) return yield* error;
        return problem;
      }).pipe(Effect.scoped),
    ),
  );
};

/**
 * Bring every commit a workspace names into its project, each under a workspace ref, and change nothing else
 * there. One call brings `HEAD` and up to 64 other tips; `left` counts the tips a further call would bring, and
 * `failed` lists the ones that no call can bring as they are.
 * Answers undefined when other commands moved the `HEAD` ref first each time.
 */
export const fetchWorkspaceCommits = Effect.fnUntraced(function* (input: FetchInput) {
  const { host, workspace, project, ref, base } = input;
  const bringHead = Effect.gen(function* () {
    // The ref is read before `HEAD`, so a move that succeeds never replaces a newer `HEAD` with an older one.
    const previous = yield* readWorkspaceRef(host, project, ref).pipe(inRepository("project", project));
    const named = yield* Effect.scoped(
      Effect.flatMap(pinnedGit(host, workspace), (repo) => namedCommits(repo)),
    ).pipe(inRepository("workspace", workspace));
    const head = named[0].commit;
    if (head === previous) return { named, head, previous, sent: undefined };
    const have = yield* recentCommits(host, project, {
      include: previous === undefined ? [base] : [previous, base],
      limit: maxHave,
    }).pipe(inRepository("project", project));
    const sent = yield* bringCommits(input, [{ ref, commit: head, expected: previous }], have).pipe(
      mapFailures((error) =>
        error.reason === "invalid-bundle"
          ? new GitRepositoryError({ ...error, message: commitProblem(input, error) ?? error.message })
          : error,
      ),
      Effect.map((sent) => ({ sent })),
      Effect.catchIf(
        ({ reason }) => reason === "ref-conflict",
        () => Effect.succeed(undefined),
      ),
    );
    return sent && { named, head, previous, ...sent };
  });
  let brought = yield* bringHead;
  for (let attempt = 1; brought === undefined && attempt < refAttempts; attempt++) brought = yield* bringHead;
  if (brought === undefined) return undefined;
  const { named, head, previous, sent } = brought;

  const kept: KeptCommit[] = [];
  const failed = new Map<string, string>();
  // Checked only now: the ref's previous value may have been all that kept one of these commits.
  const unkeptTips = Effect.gen(function* () {
    const commits = new Set(named.map(({ commit }) => commit));
    for (const commit of failed.keys()) commits.delete(commit);
    const unkept = yield* unpreservedCommits(host, project, { commits, ref }).pipe(
      inRepository("project", project),
    );
    const present = commits.difference(unkept);
    for (const { commit, lost } of named)
      if (lost !== undefined) {
        present.delete(commit);
        if (unkept.delete(commit)) failed.set(commit, lostPart("workspace", explain(input, lost).detail));
      }
    return yield* Effect.scoped(
      Effect.flatMap(pinnedGit(host, workspace), ({ refs }) => independentCommits(refs, unkept, present)),
    ).pipe(inRepository("workspace", workspace));
  });
  let tips = yield* unkeptTips;
  let have =
    tips.size === 0
      ? []
      : yield* recentCommits(host, project, { include: [head, base], limit: maxHave }).pipe(
          inRepository("project", project),
        );
  const branchesFirst = named.toSorted(
    (a, b) => Number(b.name.startsWith("refs/heads/")) - Number(a.name.startsWith("refs/heads/")),
  );
  // A commit that failed may contain others that can come, so each failure asks for the tips again.
  for (let more = tips.size > 0; more; ) {
    const failures = failed.size;
    const done = new Set([...kept.map(({ commit }) => commit), ...failed.keys()]);
    const wanted: KeptCommit[] = [];
    for (const { name, commit } of branchesFirst) {
      if (kept.length + wanted.length === maxTips) break;
      if (!tips.has(commit) || done.has(commit)) continue;
      done.add(commit);
      wanted.push({ name, commit, ref: `${ref}.${commit}` });
    }
    // One bad commit spoils the transfer it shares, so a failed transfer is tried again in halves.
    for (const parts = [wanted]; ; ) {
      const part = parts.pop();
      if (part === undefined) break;
      const [first, ...others] = part;
      if (first === undefined) continue;
      const reason = yield* bringTips(input, [first, ...others], have);
      if (reason === undefined) {
        kept.push(...part);
        have = [...part.map(({ commit }) => commit), ...have].slice(0, maxHave);
      } else if (others.length === 0) failed.set(first.commit, reason);
      else {
        const half = Math.ceil(part.length / 2);
        parts.push(part.slice(half), part.slice(0, half));
      }
    }
    tips = yield* unkeptTips;
    more = failed.size > failures && kept.length < maxTips && tips.size > 0;
  }

  const known = previous === undefined ? [base] : [base, previous];
  const count = yield* Effect.scoped(
    Effect.flatMap(pinnedGit(host, project), ({ refs }) =>
      gitOutput(refs, ["rev-list", "--count", "--ignore-missing", "--stdin"], {
        stdin: [head, ...known.map((commit) => `^${commit}`), ""].join("\n"),
      }),
    ),
  ).pipe(inRepository("project", project));
  return {
    headCommit: head,
    ...(previous === undefined ? {} : { previousCommit: previous }),
    commits: Number(count),
    ...sent,
    kept,
    failed: named.flatMap(({ name, commit }) => {
      const reason = failed.get(commit);
      return reason === undefined ? [] : [{ name, commit, reason }];
    }),
    left: tips.size,
  };
});

/** The project's `<ref>.<commit>` refs whose commit no branch, remote branch or tag of the project has. */
export const keptWorkspaceRefs = (host: InertGitHost, project: GitWorktreePin, ref: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, project);
      const listed = yield* gitOutput(refs, ["for-each-ref", "--format=%(objectname)", `${ref}.*`]);
      const commits = new Set(listed.split("\n").filter((commit) => commit !== ""));
      const alone: string[] = [];
      if (commits.size > 0)
        yield* gitLines(
          refs,
          ["rev-list", "--ignore-missing", "--stdin", "--not", "--branches", "--remotes", "--tags"],
          revisions(commits, []),
          (commit) => commits.has(commit) && alone.push(commit),
        );
      return alone.map((commit) => ({ commit, ref: `${ref}.${commit}` }));
    }),
  ).pipe(inRepository("project", project));

/**
 * The short names of the project's branches and tags, and whether the commit still needs a branch: one of
 * them has it (`current`), its branch `name` lacks it (`behind`), or there is no branch `name` (`absent`).
 */
export const projectNames = (
  host: InertGitHost,
  project: GitWorktreePin,
  { name, commit }: { readonly name: string; readonly commit: string },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, project);
      const list = (...args: readonly string[]) =>
        gitOutput(refs, ["for-each-ref", "--format=%(refname:lstrip=2)", ...args]).pipe(
          Effect.map((names) => names.split("\n").filter((name) => name !== "")),
        );
      return {
        takenNames: yield* list("refs/heads", "refs/tags"),
        branch:
          (yield* list(`--contains=${commit}`, "refs/heads")).length > 0
            ? ("current" as const)
            : (yield* list(`refs/heads/${name}`)).includes(name)
              ? ("behind" as const)
              : ("absent" as const),
      };
    }),
  ).pipe(inRepository("project", project));

/** Why a workspace could not give its `HEAD` commit. `branch` is the one it began on. */
export const workspaceHistoryProblem = (host: InertGitHost, workspace: GitWorktreePin, branch: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs, config } = yield* pinnedGit(host, workspace);
      const head = (yield* refs.run(["symbolic-ref", "--quiet", "HEAD"])).stdout.trim();
      const exists = (ref: string) =>
        gitOutput(refs, ["for-each-ref", "--format=%(refname)", ref]).pipe(
          Effect.map((names) => names.split("\n").includes(ref)),
        );
      if (head !== "" && !(yield* exists(head)))
        return {
          kind: "unborn",
          branch: head.replace(/^refs\/heads\//u, ""),
          hasOwnBranch: (yield* resolveCommit(refs, `refs/heads/${branch}`)) !== undefined,
        } as const;
      if ((yield* resolveCommit(refs, "HEAD")) === undefined || !(yield* isShallowRepository(refs)))
        return { kind: "unreadable" } as const;
      const remotes = [...config.keys()]
        .flatMap((key) => /^remote\.(.+)\.url$/su.exec(key)?.[1] ?? [])
        .filter(isPlainRefName);
      return { kind: "shallow", remote: remotes.find((name) => name === "origin") ?? remotes[0] } as const;
    }),
  );
