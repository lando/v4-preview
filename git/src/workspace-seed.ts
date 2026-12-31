import { isAbsolute, resolve } from "node:path";
import { Effect } from "effect";
import { isHttpGitUrl } from "./git-url.ts";
import { contentSettings } from "./git-view.ts";
import { type Git, gitExitError, gitOutput } from "./inert-git.ts";
import { isLiteralGitRef } from "./ref.ts";
import type { PinnedGit } from "./worktree-pin.ts";

/** A remote's address without credentials, or undefined when what is left could not be used. */
const remoteAddress = (address: string, root: string): string | undefined => {
  const [, helper, target] = /^([\w+.-]+)::(.*)$/su.exec(address) ?? [];
  if (helper !== undefined && target !== undefined) {
    // `ext::` names a command to run, not an address.
    const inner = helper.toLowerCase() === "ext" ? undefined : remoteAddress(target, root);
    return inner && `${helper}::${inner}`;
  }
  // Git reads an address as a path unless a colon comes before the first slash, and expands `~` itself.
  if (/^(?!~)[^:/]*(?:\/|$)/u.test(address) || isAbsolute(address)) return resolve(root, address);
  if (!address.includes("://")) return address;
  const url = URL.parse(address);
  if (url === null) return undefined;
  url.password = "";
  if (isHttpGitUrl(address)) {
    // A token can stand in for the user name.
    url.username = "";
    url.search = "";
    url.hash = "";
  }
  return url.href;
};

type Remotes = ReadonlyMap<string, readonly { readonly key: string; readonly address: string }[]>;

export const readRemotes = Effect.fnUntraced(function* (repo: PinnedGit) {
  const remotes = new Map<string, { readonly key: string; readonly address: string }[]>();
  const listed = yield* repo.refs.run(["config", "--null", "--get-regexp", "^remote\\..+\\.(url|pushurl)$"]);
  if (listed.exitCode === 1 && listed.stdout === "" && listed.stderr === "") return remotes;
  if (listed.exitCode !== 0) return yield* gitExitError(listed, "Could not read the project's Git remotes.");
  for (const field of listed.stdout.split("\0")) {
    const [, name, key, value] = /^remote\.(.+)\.(url|pushurl)\n(.+)$/su.exec(field) ?? [];
    if (name === undefined || key === undefined || value === undefined) continue;
    const address = remoteAddress(value, repo.pin.root);
    if (address !== undefined) remotes.set(name, [...(remotes.get(name) ?? []), { key, address }]);
  }
  return remotes;
});

/** Two branches Git cannot store together: on a disk that ignores case, or one inside the other's folder. */
const branchesCollide = (a: string, b: string) => {
  const [one, two] = [`${a}/`.toLowerCase(), `${b}/`.toLowerCase()];
  return one.startsWith(two) || two.startsWith(one);
};

/**
 * The names a workspace starts with: its own branch, the branch it starts from and that branch's upstream,
 * each remote's default branch, and the tags `git describe` finds. Nothing else of the project's history
 * enters the workspace, so deleted or unrelated work stays out of its containers.
 */
export const seedRefs = Effect.fnUntraced(function* (
  source: Git,
  input: {
    readonly branch: string;
    readonly commit: string;
    readonly remotes: Remotes;
    readonly config: ReadonlyMap<string, string>;
  },
) {
  const { branch, commit, remotes, config } = input;
  const own = `refs/heads/${branch}`;
  const refs = new Map([[own, commit]]);
  const links = new Map<string, string>();
  let upstream: { readonly branch: string; readonly remote: string; readonly merged: string } | undefined;
  const list = (...args: readonly string[]) =>
    // Git warns about a remote's stale default branch and lists the rest.
    gitOutput(source, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)",
      ...args,
    ]).pipe(
      Effect.map((text) =>
        text.split("\n").flatMap((line) => {
          const [ref, id, link, tracks] = line.split("\0");
          return ref === undefined || id === undefined || link === undefined || tracks === undefined
            ? []
            : [{ ref, id, link, tracks }];
        }),
      ),
    );
  for (const name of remotes.keys()) {
    const prefix = `refs/remotes/${name}/`;
    const found = new Map(
      (yield* list(`${prefix}HEAD`, `${prefix}main`, `${prefix}master`)).map((entry) => [entry.ref, entry]),
    );
    const link = found.get(`${prefix}HEAD`);
    // A project that was pushed, not cloned, has no record of the remote's default branch.
    const main = found.get(`${prefix}main`) ?? found.get(`${prefix}master`);
    if (link?.link.startsWith(prefix)) {
      refs.set(link.link, link.id);
      links.set(link.ref, link.link);
    } else if (main !== undefined) refs.set(main.ref, main.id);
  }

  const head = yield* source.run(["symbolic-ref", "--quiet", "HEAD"]);
  const current = head.exitCode === 0 ? head.stdout.trimEnd() : "";
  if (current.startsWith("refs/heads/")) {
    const entry = (yield* list(current)).find(({ ref }) => ref === current);
    if (entry?.id === commit && (current === own || !branchesCollide(current, own))) {
      refs.set(current, commit);
      const name = current.slice("refs/heads/".length);
      const remote = config.get(`branch.${name}.remote`);
      const [, merged] = /^refs\/heads\/(.+)$/su.exec(config.get(`branch.${name}.merge`) ?? "") ?? [];
      const tracked =
        entry.tracks === "" ? undefined : (yield* list(entry.tracks)).find(({ ref }) => ref === entry.tracks);
      if (remote !== undefined && remotes.has(remote) && merged !== undefined && tracked !== undefined) {
        // The project can keep its remote branches under other names. The workspace uses Git's own.
        const ref = `refs/remotes/${remote}/${merged}`;
        if (isLiteralGitRef(ref)) {
          refs.set(ref, tracked.id);
          upstream = { branch: name, remote, merged };
        }
      }
    }
  }
  for (const { ref, id } of yield* list(`--merged=${commit}`, "refs/tags")) refs.set(ref, id);
  return { refs, links, upstream };
});

const quoteConfig = (value: string) =>
  `"${value.replace(/[\\"]/gu, "\\$&").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;

/** Config written from known values. Copying a section instead could carry a hook, filter or helper along. */
export const workspaceConfig = Effect.fnUntraced(function* (
  repo: PinnedGit,
  remotes: Remotes,
  upstream: Effect.Success<ReturnType<typeof seedRefs>>["upstream"],
) {
  const { config } = repo;
  const lines = ["[core]", ...(yield* contentSettings(config, ["longpaths", "symlinks"]))];
  // Containers do not see the person's own Git config, and a commit needs a name.
  for (const section of ["user", "author", "committer"]) {
    const identity = ["name", "email"].flatMap((key) => {
      const value = config.get(`${section}.${key}`);
      return value === undefined ? [] : [`${key}=${quoteConfig(value)}`];
    });
    if (identity.length !== 0) lines.push(`[${section}]`, ...identity);
  }
  for (const [name, addresses] of remotes)
    lines.push(
      `[remote ${quoteConfig(name)}]`,
      ...addresses.map(({ key, address }) => `${key}=${quoteConfig(address)}`),
      `fetch=${quoteConfig(`+refs/heads/*:refs/remotes/${name}/*`)}`,
    );
  const pushDefault = config.get("remote.pushdefault");
  if (pushDefault !== undefined && remotes.has(pushDefault))
    lines.push("[remote]", `pushDefault=${quoteConfig(pushDefault)}`);
  if (upstream !== undefined)
    lines.push(
      `[branch ${quoteConfig(upstream.branch)}]`,
      `remote=${quoteConfig(upstream.remote)}`,
      `merge=${quoteConfig(`refs/heads/${upstream.merged}`)}`,
    );
  return `${lines.join("\n")}\n`;
});
