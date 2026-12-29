import { constants } from "node:fs";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { type InertGitHost, gitFs, optionalStat } from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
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
  options?: { readonly allowNullDevice: boolean },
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
    gitFs(async () => {
      // A container can put a link to a private file here after the check above.
      const file = await open(source, openFlags);
      try {
        const opened = await file.stat({ bigint: true });
        // Windows has no way to open a file without following a link.
        const followed = constants.O_NOFOLLOW === undefined && opened.ino !== info.ino;
        if (!opened.isFile() || followed) throw redirected;
        await writeFile(target, file.createReadStream({ autoClose: false }), {
          mode: Number(opened.mode) & 0o644,
        });
      } finally {
        await file.close();
      }
    }, "Could not copy Git metadata into the private view."),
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
