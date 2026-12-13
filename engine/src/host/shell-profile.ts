/**
 * The startup file of the user's shell and the `LANDO4 shellenv` block Lando keeps in it.
 *
 * Setup adds or refreshes the block and uninstall strips it, both as the invoking user. Lando
 * never elevates these writes: a profile the user cannot write is reported, never taken over.
 */
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { FilePermissionError } from "@lando/sdk/errors";
import { FileSystem } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { configSnapshotText, publishIfUnchanged, readConfigSnapshotBytes } from "../config-write/publish.ts";
import { mapFileError } from "../services/file-system.ts";

export const LANDO_SHELLENV_BEGIN = "# >>> LANDO4 shellenv >>>";
export const LANDO_SHELLENV_END = "# <<< LANDO4 shellenv <<<";

const shellName = (env: NodeJS.ProcessEnv): string => env.SHELL?.split(/[\\/]/u).at(-1) ?? "";

const profileOverride = (env: NodeJS.ProcessEnv): string | undefined =>
  env.LANDO_SHELL_PROFILE === undefined || env.LANDO_SHELL_PROFILE === ""
    ? undefined
    : env.LANDO_SHELL_PROFILE;

const profileHome = (env: NodeJS.ProcessEnv): string => env.HOME ?? env.USERPROFILE ?? homedir();

/**
 * `LANDO_SHELL_PROFILE`, else the startup file of the user's `$SHELL`, else `~/.profile`.
 * `exists` is asked only about `~/.tcshrc`, the one file whose presence changes the choice.
 */
export const defaultShellProfilePath = (
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string => {
  const override = profileOverride(env);
  if (override !== undefined) return override;
  const home = profileHome(env);
  switch (shellName(env)) {
    case "zsh":
      return join(home, ".zshrc");
    case "bash":
      return join(home, ".bashrc");
    case "fish": {
      const configHome = env.XDG_CONFIG_HOME;
      return join(
        configHome === undefined || configHome === "" ? join(home, ".config") : configHome,
        "fish",
        "config.fish",
      );
    }
    case "ksh":
    case "ksh93":
      return literalKshEnvPath(env) ?? join(home, ".kshrc");
    case "mksh":
      return literalKshEnvPath(env) ?? join(home, ".mkshrc");
    case "csh":
      return join(home, ".cshrc");
    case "tcsh": {
      // tcsh stops reading ~/.cshrc once ~/.tcshrc exists, so creating one would hide the user's.
      const tcshrc = join(home, ".tcshrc");
      return exists(tcshrc) ? tcshrc : join(home, ".cshrc");
    }
    default:
      return join(home, ".profile");
  }
};

/** {@link defaultShellProfilePath} with its existence check made through `FileSystem`. */
export const shellProfilePath = Effect.fn("ShellProfile.path")(function* (env: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem;
  const tcshrc = join(profileHome(env), ".tcshrc");
  const tcshrcExists =
    profileOverride(env) === undefined && shellName(env) === "tcsh" ? yield* fs.exists(tcshrc) : false;
  return defaultShellProfilePath(env, (path) => tcshrcExists && path === tcshrc);
});

/** A shell expansion, relative path or command substitution cannot identify a stable profile. */
export const literalKshEnvPath = (env: NodeJS.ProcessEnv): string | undefined => {
  const path = env.ENV;
  return path && isAbsolute(path) && !/[$`\\~\0\r\n]/u.test(path) ? path : undefined;
};

/** Wraps rendered shellenv lines in the markers uninstall recognizes. */
export const landoShellenvBlock = (body: string): string =>
  [LANDO_SHELLENV_BEGIN, body, LANDO_SHELLENV_END].join("\n");

/** The shell syntax a shellenv block is written in. */
export type ShellenvBlockSyntax = "posix" | "fish" | "csh";

/**
 * The data-root assignment of each shellenv syntax: the sticky pattern of the quoted literal
 * shellenv writes after `prefix`, which may span lines, and the decoder of that literal.
 */
const DATA_ROOT_ASSIGNMENTS: ReadonlyArray<{
  readonly syntax: ShellenvBlockSyntax;
  readonly prefix: string;
  readonly literal: RegExp;
  readonly decode: (literal: string) => string;
}> = [
  {
    syntax: "posix",
    prefix: "export LANDO_USER_DATA_ROOT=",
    literal: /'[^']*'(?:"'"'[^']*')*/uy,
    decode: (literal) => literal.slice(1, -1).replaceAll(`'"'"'`, "'"),
  },
  {
    syntax: "fish",
    prefix: "set -gx LANDO_USER_DATA_ROOT ",
    literal: /'(?:[^'\\]|\\['\\])*'/uy,
    decode: (literal) => literal.slice(1, -1).replace(/\\(['\\])/gu, "$1"),
  },
  {
    // Inside csh quotes a backslash escapes only `!` and a newline.
    syntax: "csh",
    prefix: "setenv LANDO_USER_DATA_ROOT ",
    literal: /'(?:[^'\\]|\\[!\n]?)*'(?:\\''(?:[^'\\]|\\[!\n]?)*')*;/uy,
    decode: (literal) =>
      literal
        .slice(1, -2)
        .replaceAll("'\\''", "'")
        .replace(/\\([!\n])/gu, "$1"),
  },
];

/**
 * Decodes only the literal quoted forms emitted by shellenv, never evaluating shell input. A body
 * with no assignment, more than one, or one in another form has no recognizable root.
 */
const blockRoot = (
  body: string,
): { readonly root: string; readonly syntax: ShellenvBlockSyntax } | undefined => {
  const roots: Array<{ readonly root: string; readonly syntax: ShellenvBlockSyntax } | undefined> = [];
  let offset = 0;
  while (offset < body.length) {
    const assignment = DATA_ROOT_ASSIGNMENTS.find(({ prefix }) => body.startsWith(prefix, offset));
    if (assignment !== undefined) {
      assignment.literal.lastIndex = offset + assignment.prefix.length;
      const literal = assignment.literal.exec(body)?.[0];
      const end = assignment.literal.lastIndex;
      const complete = literal !== undefined && /^(?:\r?\n|$)/u.test(body.slice(end));
      roots.push(complete ? { root: assignment.decode(literal), syntax: assignment.syntax } : undefined);
      // Skip the lines inside the literal, so a quoted line is never read as a statement.
      if (complete) offset = end;
    }
    const newline = body.indexOf("\n", offset);
    if (newline === -1) break;
    offset = newline + 1;
  }
  const found = roots.length === 1 ? roots[0] : undefined;
  return found === undefined || found.root.length === 0 || found.root.includes("\0") ? undefined : found;
};

type ProfileSegment =
  | { readonly _tag: "text"; readonly text: string }
  | {
      readonly _tag: "block";
      readonly text: string;
      readonly root: string | undefined;
      readonly syntax: ShellenvBlockSyntax | undefined;
    };

const MARKER_LINE = /^(# >>> LANDO4 shellenv >>>|# <<< LANDO4 shellenv <<<)\r?$/gmu;

/**
 * Splits a profile at its marker lines. `undefined` when the markers do not pair up, each opening
 * marker followed by its own closing one: then no block has boundaries Lando can trust.
 */
const parseProfile = (content: string): ReadonlyArray<ProfileSegment> | undefined => {
  const segments: ProfileSegment[] = [];
  let offset = 0;
  let open: number | undefined;
  for (const marker of content.matchAll(MARKER_LINE)) {
    if (marker[1] === LANDO_SHELLENV_BEGIN) {
      if (open !== undefined) return undefined;
      if (marker.index > offset) segments.push({ _tag: "text", text: content.slice(offset, marker.index) });
      open = marker.index;
      continue;
    }
    if (open === undefined) return undefined;
    const lineEnd = marker.index + marker[0].length;
    const end = content.startsWith("\n", lineEnd) ? lineEnd + 1 : lineEnd;
    const body = content.slice(content.indexOf("\n", open) + 1, marker.index);
    const assignment = blockRoot(body);
    segments.push({
      _tag: "block",
      text: content.slice(open, end),
      root: assignment?.root,
      syntax: assignment?.syntax,
    });
    offset = end;
    open = undefined;
  }
  if (open !== undefined) return undefined;
  if (offset < content.length) segments.push({ _tag: "text", text: content.slice(offset) });
  return segments;
};

/**
 * Passes every block whose root `owns` accepts to `rewrite` with its position among them. Blocks
 * for another data root, or with no recognizable one, are never touched.
 */
const rewriteOwnedBlocks = (
  segments: ReadonlyArray<ProfileSegment>,
  owns: (root: string) => boolean,
  rewrite: (block: string, position: number) => string,
) => {
  const foreignRoots: string[] = [];
  let manual = false;
  let found = false;
  let owned = 0;
  const content = segments
    .map((segment) => {
      if (segment._tag === "text") return segment.text;
      found = true;
      if (segment.root === undefined) {
        manual = true;
        return segment.text;
      }
      if (!owns(segment.root)) {
        foreignRoots.push(segment.root);
        return segment.text;
      }
      owned += 1;
      return rewrite(segment.text, owned - 1);
    })
    .join("");
  return { content, owned, found, manual, foreignRoots };
};

/**
 * The profile without the blocks `owns` claims. Markers that do not pair up leave the content
 * as it is and mark the profile for manual cleanup.
 */
export const inspectShellenvBlocks = (content: string, owns: (root: string) => boolean) => {
  const segments = parseProfile(content);
  if (segments === undefined) {
    return { content, found: true, manual: true, foreignRoots: [], stripped: false };
  }
  const { owned, ...blocks } = rewriteOwnedBlocks(segments, owns, () => "");
  return { ...blocks, stripped: owned > 0 };
};

/** A directory's device and inode, or its absolute path when it cannot be inspected. */
const directoryIdentity = (root: string) =>
  FileSystem.pipe(
    Effect.flatMap((fs) => fs.stat(root)),
    Effect.map((info) =>
      info.dev === undefined || info.ino === undefined || info.ino === 0
        ? `path:${resolve(root)}`
        : `inode:${info.dev}:${info.ino}`,
    ),
    Effect.catchTags({
      FileNotFoundError: () => Effect.succeed(`path:${resolve(root)}`),
      FilePermissionError: () => Effect.succeed(`path:${resolve(root)}`),
    }),
  );

/** The profile changed after setup read it, so setup left the other writer's version alone. */
export class ShellProfileChangedError extends Schema.TaggedError<ShellProfileChangedError>()(
  "ShellProfileChangedError",
  {
    message: Schema.String,
    path: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * Replaces the profile's text with `next` while it still reads `expected`. The text is staged
 * beside the file a link points at and renamed over it with that file's mode, so a failed write
 * leaves the old profile whole and a dotfiles link survives. An edit that lands between the last
 * comparison and the rename is still lost. A profile the user does not own or cannot write is
 * reported, never replaced.
 */
const replaceProfile = Effect.fnUntraced(function* (profilePath: string, expected: string, next: string) {
  const changed = new ShellProfileChangedError({
    message: `${profilePath} changed while Lando was refreshing its PATH block; Lando left it as it is now.`,
    path: profilePath,
    remediation: "Rerun `lando setup` once nothing else is editing the file.",
  });
  const { target, mode, snapshot } = yield* Effect.tryPromise({
    try: async () => {
      const target = await realpath(profilePath);
      const info = await stat(target);
      const user = process.getuid?.();
      if (user !== undefined && info.uid !== user) {
        throw new FilePermissionError({ message: `${target} belongs to another user.`, path: target });
      }
      await access(target, constants.W_OK);
      return { target, mode: info.mode & 0o7777, snapshot: await readConfigSnapshotBytes(target) };
    },
    catch: mapFileError(profilePath, `Failed to inspect ${profilePath}`),
  });
  if (configSnapshotText(snapshot) !== expected) return yield* changed;
  yield* publishIfUnchanged({
    file: target,
    content: next,
    snapshot,
    mode,
    stale: () => changed,
    writeFailure: mapFileError(target, `Failed to write ${target}`),
  });
});

/**
 * Keeps one current `block` for `userDataRoot` in the profile. A profile with no `LANDO4 shellenv`
 * block gets the block appended with `O_APPEND`, so concurrent edits by the user are never
 * overwritten; missing parent directories and the file are created as the invoking user. A stale
 * block for this data root is replaced where it stands and any further copy of it is removed,
 * which replaces the file whole and fails with `ShellProfileChangedError` when another writer
 * changed it since it was read. Any other marked block is left alone, and a profile whose
 * blocks are all for another data root (`foreign`) or include one with no recognizable root
 * (`unrecognized`) gets no block. Markers that do not pair up leave the file unchanged
 * (`malformed`), and so does a block for this data root in another syntax than `block`
 * (`other-syntax`): the file's shell reads one of them wrong, and only the user knows which.
 */
export const installShellProfileBlock = Effect.fn("ShellProfile.install")(function* (
  profilePath: string,
  block: string,
  userDataRoot: string,
) {
  const fs = yield* FileSystem;
  if (yield* fs.exists(profilePath)) {
    const content = yield* fs.readText(profilePath);
    const segments = parseProfile(content);
    if (segments === undefined) return "malformed" as const;
    const owner = yield* directoryIdentity(userDataRoot);
    const ownedRoots = new Set<string>();
    const ownedSyntaxes = new Set<ShellenvBlockSyntax | undefined>();
    for (const segment of segments) {
      if (segment._tag === "block" && segment.root !== undefined) {
        if ((yield* directoryIdentity(segment.root)) === owner) {
          ownedRoots.add(segment.root);
          ownedSyntaxes.add(segment.syntax);
        }
      }
    }
    const syntax = parseProfile(block)?.find((segment) => segment._tag === "block")?.syntax;
    if ([...ownedSyntaxes].some((owned) => owned !== syntax)) return "other-syntax" as const;
    const refreshed = rewriteOwnedBlocks(
      segments,
      (root) => ownedRoots.has(root),
      (stale, position) => (position === 0 ? `${block}${/\r?\n$/u.exec(stale)?.[0] ?? ""}` : ""),
    );
    if (refreshed.found) {
      if (refreshed.owned === 0) return refreshed.manual ? ("unrecognized" as const) : ("foreign" as const);
      if (refreshed.content === content) return "present" as const;
      yield* replaceProfile(profilePath, content, refreshed.content);
      return "refreshed" as const;
    }
  } else {
    yield* fs.mkdir(dirname(profilePath));
  }
  yield* fs.append(profilePath, `\n${block}\n`);
  return "appended" as const;
});
