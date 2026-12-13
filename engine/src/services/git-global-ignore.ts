import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Result } from "effect";
import { type GitIgnoreHost, findExcludesFile, readExcludesFile } from "./git-global-ignore-file.ts";

const patterns = [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"] as const;
const begin = "# >>> LANDO4 gitignore";
const end = "# <<< LANDO4 gitignore <<<\n";

/** Match only global, unanchored entries. A user's own entries never become Lando's. */
const missingPatterns = (content: string) => {
  const lines = content
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/ +$/u, ""));
  return patterns.filter((pattern) => lines.lastIndexOf(pattern) <= lines.lastIndexOf(`!${pattern}`));
};

const render = (owner: string, entries: readonly string[], separator: string) => {
  const body = `${entries.join("\n")}\n`;
  // Bind the separator too: stripping a block appended to an unterminated line must recover
  // the original file, not silently add or drop a newline.
  return `${separator}${begin} ${owner} ${sha256Hex(owner + separator + body)} >>>\n${body}${end}`;
};

const appendBlock = (content: string, owner: string, entries: readonly string[]) =>
  content + render(owner, entries, content && !content.endsWith("\n") ? "\n" : "");

type Edit =
  | { readonly ownership: "absent" | "modified"; readonly install?: string; readonly remove?: never }
  | { readonly ownership: "owned"; readonly install?: string; readonly remove: string }
  | { readonly ownership: "foreign"; readonly install?: never; readonly remove?: never };

const edits = (content: string, owner: string, missing: readonly string[]): Edit => {
  const start = content.indexOf(begin);
  const finish = content.indexOf(end);
  if (start === -1 && !content.includes(end.trimEnd())) {
    if (!missing.length) return { ownership: "absent" };
    return { ownership: "absent", install: appendBlock(content, owner, missing) };
  }
  if (
    start === -1 ||
    finish <= start ||
    (start > 0 && content[start - 1] !== "\n") ||
    start !== content.lastIndexOf(begin) ||
    finish !== content.lastIndexOf(end.trimEnd())
  )
    return { ownership: "modified" };
  const after = content.slice(finish + end.length);
  const before = content.slice(0, start);
  const block = content.slice(start, finish + end.length);
  const stamp = /^# >>> LANDO4 gitignore ([0-9a-f]{64}) ([0-9a-f]{64}) >>>\n/u.exec(block);
  if (!stamp) return { ownership: "modified" };
  if (stamp[1] !== owner) return { ownership: "foreign" };
  const body = block.slice(stamp[0].length, -end.length);
  const lines = body.split("\n");
  const present = patterns.filter((pattern) => lines.includes(pattern));
  const desired = missingPatterns(before + after);
  for (const separator of ["", "\n"]) {
    if (!before.endsWith(separator)) continue;
    const prefix = before.slice(0, before.length - separator.length);
    const unchanged = render(owner, present, separator) === separator + block;
    if (unchanged) {
      const remove = (after ? before : prefix) + after;
      if (!missing.length) return { ownership: "owned", remove };
      return { ownership: "owned", remove, install: appendBlock(remove, owner, desired) };
    }
    // Restore a deleted entry on setup only when the original stamp proves exactly what was
    // deleted, and there is no other edit inside the block. Purge never removes an edited block.
    if (
      missing.length &&
      present.every((line) => desired.includes(line)) &&
      body === present.map((line) => `${line}\n`).join("") &&
      render(owner, desired, separator).startsWith(separator + stamp[0])
    )
      return { ownership: "modified", install: prefix + render(owner, desired, separator) + after };
  }
  return { ownership: "modified" };
};

/** Inspection is read-only. Only setup and a confirmed purge run the corresponding edit. */
export const planGitGlobalIgnore = Effect.fn("GitGlobalIgnore.plan")(function* (host: GitIgnoreHost) {
  const target = yield* findExcludesFile(host);
  if (typeof target === "string") return { status: target } as const;
  const read = yield* readExcludesFile(target, host.userDataRoot).pipe(Effect.result);
  if (Result.isFailure(read)) return { status: "unsafe" } as const;
  const { root, content, replace } = read.success;
  const missing = missingPatterns(content);
  const edit = edits(content, sha256Hex(root), missing);
  return {
    status: "inspected",
    path: target.file,
    missing,
    ownership: edit.ownership,
    install: edit.install === undefined ? undefined : replace(edit.install),
    remove: edit.remove === undefined ? undefined : replace(edit.remove),
  } as const;
});
