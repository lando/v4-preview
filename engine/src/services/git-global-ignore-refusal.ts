import {
  PRIVATE_WRITE_REFUSAL_REASONS,
  type PrivateWriteEntryKind,
  displayablePath,
  privateWriteRemedy,
} from "@lando/paths/private-write";
import { quoteShellPath } from "@lando/paths/shell-quote";

/** Every cause an inspected global Git ignore target can be refused for. */
const GIT_IGNORE_UNSAFE_REASONS = [
  ...PRIVATE_WRITE_REFUSAL_REASONS,
  "relative-path",
  "unsafe-path",
  "outside-home",
  "protected-path",
  "disabled",
  "config-unsafe",
  "not-regular-file",
  "hard-link",
  "read-only",
  "special-mode-bits",
  "inside-git-worktree",
  "too-large",
  "not-text",
  "changed",
  "probe-failed",
] as const;

export type GitIgnoreUnsafeReason = (typeof GIT_IGNORE_UNSAFE_REASONS)[number];
export type GitIgnoreWriteFailureReason = GitIgnoreUnsafeReason | "commit-refused" | "write-failed";
export type GitIgnoreWriteReason = GitIgnoreWriteFailureReason | "sync-failed";

export type GitIgnoreWorkTreeKind = "work tree" | "git directory";
export type GitIgnorePathSetting =
  | "HOME"
  | "USERPROFILE"
  | "XDG_CONFIG_HOME"
  | "GIT_CONFIG_GLOBAL"
  | "core.excludesFile";

export type GitIgnoreWriteOutcome =
  | { readonly status: "published"; readonly path: string }
  | { readonly status: "sync-failed"; readonly path: string }
  | {
      readonly status: "failed";
      readonly reason: GitIgnoreWriteFailureReason;
      readonly path: string;
      readonly mode?: number;
      readonly kind?: PrivateWriteEntryKind;
      readonly configSource?: string;
      readonly pathSetting?: GitIgnorePathSetting;
      readonly workTreeKind?: GitIgnoreWorkTreeKind;
      readonly workTreeRelocatable?: boolean;
    };

export interface GitIgnoreUnsafe {
  readonly reason: GitIgnoreUnsafeReason;
  readonly path?: string;
  readonly mode?: number;
  readonly kind?: PrivateWriteEntryKind;
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}

export interface GitIgnoreUnsafeRefusal {
  readonly reason: GitIgnoreUnsafeReason;
  readonly path: string;
  readonly mode?: number;
  readonly kind?: PrivateWriteEntryKind;
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}

export class GitIgnoreUnsafeError extends Error {
  readonly reason: GitIgnoreUnsafeReason;
  readonly path: string;
  readonly mode?: number;
  readonly kind?: PrivateWriteEntryKind;
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;

  constructor(refusal: GitIgnoreUnsafeRefusal) {
    super(`Unsafe global Git ignore target (${refusal.reason}): ${refusal.path}`);
    this.name = "GitIgnoreUnsafeError";
    this.reason = refusal.reason;
    this.path = refusal.path;
    if (refusal.mode !== undefined) this.mode = refusal.mode;
    if (refusal.kind !== undefined) this.kind = refusal.kind;
    if (refusal.configSource !== undefined) this.configSource = refusal.configSource;
    if (refusal.pathSetting !== undefined) this.pathSetting = refusal.pathSetting;
    if (refusal.workTreeKind !== undefined) this.workTreeKind = refusal.workTreeKind;
    if (refusal.workTreeRelocatable !== undefined) this.workTreeRelocatable = refusal.workTreeRelocatable;
  }
}

const quotePath = (path: string | undefined): string | undefined =>
  path !== undefined && displayablePath(path) ? quoteShellPath(path) : undefined;

const causeClause = (reason: GitIgnoreWriteReason): string => {
  switch (reason) {
    case "world-writable":
      return "which other users can write to";
    case "shared-group-writable":
      return "which its group can write to";
    case "group-unproven":
      return "whose group Lando could not prove private";
    case "foreign-owner":
      return "which belongs to another user";
    case "not-directory":
      return "which is not a directory";
    case "symlink":
      return "which is a symbolic link";
    case "unreadable":
      return "which Lando could not read safely";
    case "insecure-mode":
      return "which does not have the required owner-only permissions";
    case "inside-git-worktree":
      return "which is inside a Git work tree";
    default:
      return `which Lando refused (${reason})`;
  }
};

const workTreeLabel = (kind: GitIgnoreWorkTreeKind | undefined): string =>
  kind === "work tree"
    ? "Git work tree"
    : kind === "git directory"
      ? "Git directory"
      : "Git work tree or Git directory";

const workTreeRemedy = (input: {
  readonly path?: string;
  readonly targetPath?: string;
  readonly missing?: readonly string[];
  readonly configSource?: string;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}): string => {
  const where = quotePath(input.path) ?? "the reported path";
  const label = workTreeLabel(input.workTreeKind);
  if (input.configSource !== undefined) {
    const source = quotePath(input.configSource) ?? "the reported Git config file";
    const move = `Move the Git config file ${source} out of the ${label} at ${where}, or stop including it, so Lando can manage your global Git ignore file.`;
    if (input.targetPath !== undefined && input.missing !== undefined) {
      const target = quotePath(input.targetPath) ?? "the reported ignore file";
      return `${move} Alternatively, add the missing global Git ignore rules to ${target} by hand: ${input.missing.join(", ")}.`;
    }
    return move;
  }
  const alternative =
    input.workTreeRelocatable === true
      ? ` Alternatively, point core.excludesFile outside that ${label} and rerun.`
      : "";
  if (input.targetPath !== undefined && input.missing !== undefined) {
    const target = quotePath(input.targetPath) ?? "the reported ignore file";
    const handEdit = `Add the missing global Git ignore rules to ${target} by hand: ${input.missing.join(", ")}.`;
    return `${handEdit} Lando won't edit that file because the ${label} at ${where} contains it.${alternative}`;
  }
  const lead = `Lando won't edit a global Git ignore file inside the ${label} at ${where}.`;
  const handEdit = "Add the rules to your global Git ignore file by hand.";
  return input.workTreeRelocatable === true
    ? `${lead} ${handEdit} Alternatively, point core.excludesFile outside that ${label} and rerun.`
    : `${lead} ${handEdit}`;
};

/** Names a config file whose containing path refused, for warning and doctor messages. */
export const gitIgnoreConfigSourceCause = (input: {
  readonly reason: GitIgnoreWriteReason;
  readonly path?: string;
  readonly configSource?: string;
}): string | undefined => {
  if (input.configSource === undefined || input.path === undefined || input.configSource === input.path)
    return undefined;
  const source = quotePath(input.configSource) ?? input.configSource;
  const where = quotePath(input.path) ?? input.path;
  return `the Git config file ${source} sits in ${where}, ${causeClause(input.reason)}`;
};

/** The human fix for an unsafe global Git ignore target, shared by setup and doctor. */
export const gitIgnoreUnsafeRemedy = (refusal: {
  readonly reason: GitIgnoreWriteReason;
  readonly path?: string;
  readonly kind?: PrivateWriteEntryKind;
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}): string => {
  const quoted = quotePath(refusal.path);
  const where = quoted ?? "the reported path";
  const kind = refusal.kind;
  const setting = refusal.pathSetting ?? "core.excludesFile";
  switch (refusal.reason) {
    case "world-writable":
    case "shared-group-writable":
    case "group-unproven":
    case "foreign-owner":
    case "not-directory":
    case "symlink":
    case "unreadable":
    case "insecure-mode":
      return privateWriteRemedy({
        reason: refusal.reason,
        path: refusal.path ?? "",
        ...(kind === undefined ? {} : { kind }),
      });
    case "relative-path":
      if (quoted === undefined)
        return setting === "GIT_CONFIG_GLOBAL"
          ? "Set GIT_CONFIG_GLOBAL to an absolute path, or unset it so Git uses its default global config; it is empty."
          : `Set ${setting} to an absolute path; it is empty.`;
      return setting === "GIT_CONFIG_GLOBAL"
        ? `Set GIT_CONFIG_GLOBAL to an absolute path, or unset it so Git uses its default global config; ${quoted} is relative.`
        : `Set ${setting} to an absolute path; ${quoted} is relative.`;
    case "unsafe-path":
      if (setting === "GIT_CONFIG_GLOBAL")
        return `Set GIT_CONFIG_GLOBAL to an absolute path that contains no control characters or .. segments, or unset it so Git uses its default global config; ${where} cannot be used safely.`;
      if (setting === "core.excludesFile")
        return `Set core.excludesFile to an absolute path that contains no control characters or .. segments, or remove that setting so Lando can manage its default; ${where} cannot be used safely.`;
      return `Set ${setting} to an absolute path that contains no control characters or .. segments; ${where} cannot be used safely.`;
    case "outside-home":
      return `Move core.excludesFile inside your home directory or XDG config directory, or remove the setting so Lando can manage its default; ${where} is outside both.`;
    case "protected-path":
      return `Point core.excludesFile somewhere other than a Git config file, a .git directory, or a Lando root; Lando will not edit ${where}.`;
    case "disabled":
      return "core.excludesFile is set to an empty value, which disables global Git excludes. Set it to a file Lando may manage if you want Lando's ignore rules.";
    case "config-unsafe":
      return "Check your global Git configuration with `git config --global --list`, remove broken or rejected entries, then rerun.";
    case "not-regular-file":
      return `Replace ${where} with a regular file, or choose another core.excludesFile path.`;
    case "hard-link":
      return `Remove the hard link on ${where} and leave one regular file, or choose another core.excludesFile path.`;
    case "read-only":
      return quoted === undefined
        ? "Make the reported path writable by your user, then rerun."
        : `Make ${quoted} writable by your user with \`chmod u+w ${quoted}\`, then rerun.`;
    case "special-mode-bits":
      return quoted === undefined
        ? "Remove the special permission bits from the reported path (mode 0600)."
        : `Remove the special permission bits from ${quoted} with \`chmod 600 ${quoted}\`.`;
    case "inside-git-worktree":
      return workTreeRemedy({
        ...(refusal.path === undefined ? {} : { path: refusal.path }),
        ...(refusal.configSource === undefined ? {} : { configSource: refusal.configSource }),
        ...(refusal.workTreeKind === undefined ? {} : { workTreeKind: refusal.workTreeKind }),
        ...(refusal.workTreeRelocatable === undefined
          ? {}
          : { workTreeRelocatable: refusal.workTreeRelocatable }),
      });
    case "too-large":
      return `Replace ${where} with a Git ignore file smaller than 1 MiB.`;
    case "not-text":
      return `Remove binary or NUL bytes from ${where} so Lando can read it as UTF-8 Git ignore text.`;
    case "changed":
      return "The Git ignore file changed during inspection; wait for other programs to finish, then retry.";
    case "probe-failed":
      return `Git could not evaluate the global ignore rules from ${where}; check that Git runs from your PATH, then rerun.`;
    case "commit-refused":
      return `The global Git ignore file changed before Lando could write it; check ${where} manually or run \`lando setup\` again.`;
    case "write-failed":
      return `Check that ${where}, its directory, and your disk allow writing, then run \`lando setup\` again.`;
    case "sync-failed":
      return `The file change is already in place; check ${where}, and run \`lando setup\` again only if you need to verify it.`;
    default:
      return refusal.reason satisfies never;
  }
};

const reasonDescriptions: Readonly<Record<GitIgnoreUnsafeReason, string>> = {
  "world-writable": "other users can write to it",
  "shared-group-writable": "its group can write to it and is not your private group",
  "group-unproven": "Lando could not prove its group is private to you",
  "foreign-owner": "it belongs to another user",
  "not-directory": "it is not a directory",
  symlink: "it is a symbolic link",
  unreadable: "Lando could not read it safely",
  "insecure-mode": "its permissions are not the required owner-only mode",
  "relative-path": "the path is relative",
  "unsafe-path": "the path is not a safe absolute path",
  "outside-home": "core.excludesFile is outside your home and XDG config directories",
  "protected-path": "it is a protected Git or Lando path",
  disabled: "core.excludesFile is empty",
  "config-unsafe": "Git could not read its global configuration",
  "not-regular-file": "it is not a regular file",
  "hard-link": "it has more than one hard link",
  "read-only": "it is not writable by your user",
  "special-mode-bits": "it has special permission bits",
  "inside-git-worktree": "it is inside a Git work tree",
  "too-large": "it is larger than 1 MiB",
  "not-text": "it is not UTF-8 text",
  changed: "it changed during inspection",
  "probe-failed": "Git could not evaluate its rules",
};

/**
 * The fix when an unsafe target can be read but Lando will not edit it: name the file to edit and
 * its missing rules, using the resolved target for a symlink; keep permission fixes where useful.
 */
export const gitIgnoreManualRemedy = (refusal: {
  readonly reason: GitIgnoreUnsafeReason;
  readonly path?: string;
  readonly targetPath: string;
  readonly missing: readonly string[];
  readonly kind?: PrivateWriteEntryKind;
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}): string => {
  const quotedTarget = quotePath(refusal.targetPath) ?? "the reported Git ignore file";
  const handEdit = `Add the missing global Git ignore rules to ${quotedTarget}: ${refusal.missing.join(", ")}.`;
  switch (refusal.reason) {
    case "inside-git-worktree":
      return workTreeRemedy({
        ...(refusal.path === undefined ? {} : { path: refusal.path }),
        targetPath: refusal.targetPath,
        missing: refusal.missing,
        ...(refusal.configSource === undefined ? {} : { configSource: refusal.configSource }),
        ...(refusal.workTreeKind === undefined ? {} : { workTreeKind: refusal.workTreeKind }),
        ...(refusal.workTreeRelocatable === undefined
          ? {}
          : { workTreeRelocatable: refusal.workTreeRelocatable }),
      });
    case "world-writable":
    case "shared-group-writable":
    case "group-unproven":
    case "foreign-owner":
    case "read-only":
    case "special-mode-bits":
    case "insecure-mode":
      return `${gitIgnoreUnsafeRemedy(refusal)} ${handEdit}`;
    default:
      return `${handEdit} Lando does not edit this file because ${reasonDescriptions[refusal.reason]}.`;
  }
};
