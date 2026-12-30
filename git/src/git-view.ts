import { constants } from "node:fs";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { type InertGitHost, alternateObjects, gitFs, optionalStat } from "./inert-git.ts";
import { type GitRepositoryError, repositoryError } from "./repository-error.ts";
import type { PinnedGit } from "./worktree-pin.ts";

const gitBoolean = (value: string) =>
  /^(?:true|yes|on|1)$/iu.test(value) ? "true" : /^(?:false|no|off|0)?$/iu.test(value) ? "false" : undefined;

const optionalRealpath = (path: string) =>
  realpath(path).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });

const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export const copyRegular = Effect.fnUntraced(function* (
  source: string,
  target: string,
  options?: {
    readonly allowNullDevice?: boolean;
    readonly flag?: "wx";
    readonly mode?: number;
    readonly message?: string;
    readonly reason?: GitRepositoryError["reason"];
  },
) {
  const info = yield* gitFs(() => optionalStat(source), "Could not inspect Git metadata.");
  if (info === undefined) return false;
  if (options?.allowNullDevice && info.isCharacterDevice()) {
    const nullDevice = yield* gitFs(() => optionalRealpath("/dev/null"), "Could not locate the null device.");
    if (source === nullDevice) return false;
  }
  const redirected = repositoryError("git-redirected", "Git metadata is not a regular file.", [source]);
  if (!info.isFile()) return yield* redirected;
  yield* Effect.uninterruptible(
    gitFs(
      async () => {
        // A container can put a link to a private file here after the check above.
        const file = await open(source, openFlags);
        try {
          const opened = await file.stat({ bigint: true });
          // Windows has no way to open a file without following a link.
          const followed = constants.O_NOFOLLOW === undefined && opened.ino !== info.ino;
          if (!opened.isFile() || followed) throw redirected;
          await writeFile(target, file.createReadStream({ autoClose: false }), {
            mode: options?.mode ?? Number(opened.mode) & 0o644,
            ...(options?.flag === undefined ? {} : { flag: options.flag }),
          });
        } finally {
          await file.close();
        }
      },
      options?.message ?? "Could not copy Git metadata into the private view.",
      options?.reason,
    ),
  );
  return true;
});

/** The `[core]` lines that decide which bytes Git writes to disk and reads back, given their current values. */
export const contentSettings = Effect.fnUntraced(function* (
  config: ReadonlyMap<string, string>,
  switches: readonly string[],
) {
  const lines: string[] = [];
  for (const [names, read] of [
    [switches, gitBoolean],
    [["autocrlf"], (raw: string) => (raw.toLowerCase() === "input" ? "input" : gitBoolean(raw))],
    [["eol"], (raw: string) => /^(?:lf|crlf|native)$/u.exec(raw.toLowerCase())?.[0]],
  ] as const) {
    for (const name of names) {
      const raw = config.get(`core.${name}`);
      if (raw === undefined) continue;
      const value = read(raw);
      if (value === undefined)
        return yield* repositoryError("unsupported-layout", `Cannot interpret Git's core.${name} value.`);
      lines.push(`${name}=${value}`);
    }
  }
  return lines;
});

/** Copy the person's own ignore and attributes files, which decide what Git writes and reports, into `xdg`. */
export const personalSettings = Effect.fnUntraced(function* (
  host: InertGitHost,
  { pin, paths }: PinnedGit,
  xdg: string,
) {
  const xdgGit = join(xdg, "git");
  yield* Effect.uninterruptible(
    gitFs(
      () => mkdir(xdgGit, { recursive: true, mode: 0o700 }),
      "Could not prepare the private Git settings directory.",
    ),
  );
  for (const [key, name] of [
    ["core.excludesfile", "ignore"],
    ["core.attributesfile", "attributes"],
  ] as const) {
    const configured = paths.get(key);
    const source =
      configured === undefined
        ? join(host.environment.XDG_CONFIG_HOME, "git", name)
        : resolve(pin.root, configured);
    if (configured !== "") {
      const physical = yield* gitFs(
        () => optionalRealpath(source),
        "Could not locate the configured Git settings file.",
      );
      if (physical !== undefined)
        yield* copyRegular(physical, join(xdgGit, name), { allowNullDevice: configured !== undefined });
    }
  }
  return { XDG_CONFIG_HOME: xdg };
});

export const openWorktreeView = Effect.fnUntraced(function* (
  host: InertGitHost,
  repo: PinnedGit,
  options: { readonly head: string; readonly workTree?: string },
) {
  const { directory, pin, config } = repo;
  const workTree = options.workTree ?? pin.root;
  const dir = join(directory, "view");
  const format = repo.objectFormat;
  const rawCheckStat = config.get("core.checkstat");
  if (rawCheckStat !== undefined && !/^(?:default|minimal)$/iu.test(rawCheckStat))
    return yield* repositoryError("unsupported-layout", "Cannot interpret Git's core.checkstat value.");
  const core = [
    `repositoryformatversion=${format === "sha256" ? "1" : "0"}`,
    "untrackedcache=false",
    "bare=false",
    ...(yield* contentSettings(config, [
      "filemode",
      "ignorecase",
      "symlinks",
      "precomposeunicode",
      "longpaths",
      "trustctime",
    ])),
    ...(rawCheckStat === undefined ? [] : [`checkstat=${rawCheckStat.toLowerCase()}`]),
  ];
  yield* Effect.uninterruptible(
    gitFs(async () => {
      await mkdir(dir, { mode: 0o700 });
      for (const name of ["objects", "objects/pack", "refs", "info"])
        await mkdir(join(dir, name), { mode: 0o700 });
      await writeFile(
        join(dir, "config"),
        `[core]\n${core.join("\n")}\n${format === "sha256" ? "[extensions]\nobjectformat=sha256\n" : ""}`,
        { mode: 0o600 },
      );
      await writeFile(join(dir, "HEAD"), `${options.head}\n`, { mode: 0o600 });
    }, "Could not prepare the private Git view."),
  );
  yield* copyRegular(join(pin.commonDir, "info", "exclude"), join(dir, "info", "exclude"));
  // Attributes influence bytes even without a driver. No driver config enters this view.
  yield* copyRegular(join(pin.commonDir, "info", "attributes"), join(dir, "info", "attributes"));
  const personal = yield* personalSettings(host, repo, join(dir, "xdg"));
  const selectors = {
    GIT_DIR: dir,
    GIT_WORK_TREE: workTree,
    ...personal,
  };
  const alternate = { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects(pin.commonDir) };
  const index = (name: string) =>
    repo.git({
      ...selectors,
      ...alternate,
      GIT_INDEX_FILE: join(dir, name),
    });
  return {
    dir,
    git: index("index"),
    index,
    isolated: repo.git(selectors),
    ignoreCase: gitBoolean(config.get("core.ignorecase") ?? "false") === "true",
  };
});
