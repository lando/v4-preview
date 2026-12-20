import { makeGitIgnoreProbe } from "@lando/git/repository";
import type { PrivateWriteEntryKind } from "@lando/paths/private-write";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Result } from "effect";
import {
  type ExcludesDirectoryChainOps,
  type ExcludesProbeHost,
  type GitIgnoreHost,
  findExcludesFile,
  readExcludesFile,
  readUnmanagedExcludesFile,
} from "./git-global-ignore-file.ts";
import {
  type GitIgnorePathSetting,
  type GitIgnoreUnsafe,
  GitIgnoreUnsafeError,
  type GitIgnoreUnsafeReason,
  type GitIgnoreWorkTreeKind,
} from "./git-global-ignore-refusal.ts";

export type { GitIgnoreWriteOutcome } from "./git-global-ignore-refusal.ts";
export {
  gitIgnoreConfigSourceCause,
  gitIgnoreManualRemedy,
  gitIgnoreUnsafeRemedy,
} from "./git-global-ignore-refusal.ts";

export interface GitIgnoreUnsafePlan {
  readonly status: "unsafe";
  readonly reason: GitIgnoreUnsafeReason;
  readonly path?: string;
  readonly mode?: number;
  readonly kind?: PrivateWriteEntryKind;
  readonly targetPath?: string;
  readonly missing?: readonly string[];
  readonly configSource?: string;
  readonly pathSetting?: GitIgnorePathSetting;
  readonly workTreeKind?: GitIgnoreWorkTreeKind;
  readonly workTreeRelocatable?: boolean;
}

const patterns = [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"] as const;
const begin = "# >>> LANDO4 gitignore";
const end = "# <<< LANDO4 gitignore <<<\n";

const possibleEntries = Array.from({ length: (1 << patterns.length) - 1 }, (_, index) =>
  patterns.filter((_, bit) => (index + 1) & (1 << bit)),
);

// The root probes require basename coverage independent of any scoped positives. For
// each path prefix with a negation, replay that scope (and only that scope) in a
// synthetic directory, letting Git order and match the scoped and unscoped rules.
const coverageProbe = (content: string) => {
  const scopes = new Map<string, string>();
  const rules = content
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .flatMap((line) => {
      if (line.startsWith("#") || /\/ *$/u.test(line)) return [];
      const negated = line.startsWith("!");
      const pattern = (negated ? line.slice(1) : line).replace(/^(?:\*{2,}\/)+(?=[^/]*$)/u, "");
      const slash = pattern.lastIndexOf("/");
      const scope = pattern.slice(slash > 0 && pattern.startsWith("/") ? 1 : 0, slash + 1);
      if (negated && scope && !scopes.has(scope)) scopes.set(scope, `scope-${scopes.size}`);
      return [{ scope, basename: pattern.slice(slash + 1), prefix: negated ? "!" : "" }];
    });
  const projected = rules.flatMap(({ scope, basename, prefix }) => {
    if (!scope) return [`${prefix}${basename}`];
    const dir = scopes.get(scope);
    return dir === undefined ? [] : [`${prefix}/${dir}/${basename}`];
  });
  // An ignored synthetic parent would hide an exception for reasons unrelated to
  // its original scope. Paths are only queried, never created.
  const dirs = [...scopes.values()];
  const paths = [...patterns, ...dirs.flatMap((dir) => patterns.map((name) => `${dir}/${name}`))];
  return { paths, rules: ["#", ...projected, ...dirs.map((dir) => `!/${dir}/`), ""].join("\n") };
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

const edits = Effect.fnUntraced(function* (
  {
    content,
    owner,
    missing,
  }: { readonly content: string; readonly owner: string; readonly missing: readonly string[] },
  missingPatterns: (content: string) => Effect.Effect<readonly string[], unknown>,
): Effect.fn.Return<Edit, unknown> {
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
  if (body !== present.map((line) => `${line}\n`).join("")) return { ownership: "modified" };
  for (const separator of ["", "\n"]) {
    if (!before.endsWith(separator)) continue;
    const prefix = before.slice(0, before.length - separator.length);
    const remove = (after ? before : prefix) + after;
    const unchanged = render(owner, present, separator) === separator + block;
    if (unchanged) {
      if (!missing.length) return { ownership: "owned", remove };
      const desired = yield* missingPatterns(remove);
      return { ownership: "owned", remove, install: appendBlock(remove, owner, desired) };
    }
    // Restore a deleted entry on setup only when the original stamp proves exactly what was
    // deleted, and there is no other edit inside the block. Purge never removes an edited block.
    if (!missing.length) continue;
    const original = possibleEntries.find(
      (entries) =>
        present.every((line) => entries.includes(line)) &&
        render(owner, entries, separator).startsWith(separator + stamp[0]),
    );
    if (original === undefined) continue;
    const restored = prefix + render(owner, original, separator) + after;
    if (!(yield* missingPatterns(restored)).length) return { ownership: "modified", install: restored };
    const desired = yield* missingPatterns(remove);
    return { ownership: "modified", install: appendBlock(remove, owner, desired) };
  }
  return { ownership: "modified" };
});

const unsafeFields = (refusal: GitIgnoreUnsafe) =>
  ({
    status: "unsafe",
    reason: refusal.reason,
    ...(refusal.path === undefined ? {} : { path: refusal.path }),
    ...(refusal.mode === undefined ? {} : { mode: refusal.mode }),
    ...(refusal.kind === undefined ? {} : { kind: refusal.kind }),
    ...(refusal.configSource === undefined ? {} : { configSource: refusal.configSource }),
    ...(refusal.pathSetting === undefined ? {} : { pathSetting: refusal.pathSetting }),
    ...(refusal.workTreeKind === undefined ? {} : { workTreeKind: refusal.workTreeKind }),
    ...(refusal.workTreeRelocatable === undefined
      ? {}
      : { workTreeRelocatable: refusal.workTreeRelocatable }),
  }) as const;

const unsafePlan = (refusal: GitIgnoreUnsafe): GitIgnoreUnsafePlan => unsafeFields(refusal);

const unmanagedPlan = (
  refusal: GitIgnoreUnsafe,
  targetPath: string,
  missing: readonly string[],
): GitIgnoreUnsafePlan => ({
  ...unsafeFields(refusal),
  targetPath,
  missing,
});

const missingPatternsFor = (
  probe: (content: string, paths: readonly string[]) => Effect.Effect<readonly string[], unknown>,
  candidate: string,
) => {
  const { rules, paths } = coverageProbe(candidate);
  return probe(rules, paths).pipe(
    Effect.map((missing) => {
      const names = new Set(missing.map((path) => path.slice(path.lastIndexOf("/") + 1)));
      return patterns.filter((name) => names.has(name));
    }),
  );
};

/** A target unsafe to edit can still be read for coverage; unreachable files keep the old refusal. */
const inspectReadableUnsafe = Effect.fnUntraced(function* (
  probeHost: ExcludesProbeHost,
  refusal: GitIgnoreUnsafe,
  candidatePath: string,
) {
  const readable = yield* Effect.promise(() => readUnmanagedExcludesFile(candidatePath));
  if (readable === undefined) return undefined;
  const missing = yield* Effect.gen(function* () {
    const probe = yield* makeGitIgnoreProbe(probeHost);
    return yield* missingPatternsFor(probe, readable.content);
  }).pipe(Effect.scoped, Effect.result);
  return Result.isFailure(missing) ? undefined : unmanagedPlan(refusal, readable.targetPath, missing.success);
});

/** Purge must protect a discovered excludes file whether or not we can edit it. */
export const inspectGitGlobalIgnore = Effect.fn("GitGlobalIgnore.plan")(function* (
  host: GitIgnoreHost,
  chain?: ExcludesDirectoryChainOps,
) {
  const found = yield* findExcludesFile(host, chain);
  const discoveredPath = "discoveredPath" in found ? found.discoveredPath : undefined;
  if (found.status === "unavailable") return { discoveredPath, plan: { status: "unavailable" } } as const;
  if (found.status === "unsafe") {
    if ("targetFile" in found && found.targetFile !== undefined && "probe" in found) {
      const unmanaged = yield* inspectReadableUnsafe(found.probe, found, found.targetFile);
      if (unmanaged !== undefined) return { discoveredPath, plan: unmanaged } as const;
    }
    return { discoveredPath, plan: unsafePlan(found) } as const;
  }
  const read = yield* readExcludesFile(found.target, host.userDataRoot).pipe(Effect.result);
  if (Result.isFailure(read)) {
    const refusal: GitIgnoreUnsafe =
      read.failure instanceof GitIgnoreUnsafeError
        ? {
            reason: read.failure.reason,
            path: read.failure.path,
            ...(read.failure.mode === undefined ? {} : { mode: read.failure.mode }),
            ...(read.failure.kind === undefined ? {} : { kind: read.failure.kind }),
            ...(read.failure.configSource === undefined ? {} : { configSource: read.failure.configSource }),
            ...(read.failure.pathSetting === undefined ? {} : { pathSetting: read.failure.pathSetting }),
            ...(read.failure.workTreeKind === undefined ? {} : { workTreeKind: read.failure.workTreeKind }),
            ...(read.failure.workTreeRelocatable === undefined
              ? {}
              : { workTreeRelocatable: read.failure.workTreeRelocatable }),
          }
        : { reason: "unreadable", path: found.target.file, kind: "file" };
    const unmanaged = yield* inspectReadableUnsafe(found.probe, refusal, found.target.file);
    return { discoveredPath, plan: unmanaged ?? unsafePlan(refusal) } as const;
  }
  const { root, content, replace } = read.success;
  const planned = yield* Effect.gen(function* () {
    const probe = yield* makeGitIgnoreProbe(found.probe);
    const missingPatterns = (candidate: string) => missingPatternsFor(probe, candidate);
    const missing = yield* missingPatterns(content);
    const edit = yield* edits({ content, owner: sha256Hex(root), missing }, missingPatterns);
    return { missing, edit };
  }).pipe(Effect.scoped, Effect.result);
  if (Result.isFailure(planned)) {
    return {
      discoveredPath,
      plan: unsafePlan({ reason: "probe-failed", path: found.target.file, kind: "file" }),
    } as const;
  }
  const { missing, edit } = planned.success;
  return {
    discoveredPath,
    plan: {
      status: "inspected",
      path: found.target.file,
      missing,
      ownership: edit.ownership,
      install: edit.install === undefined ? undefined : replace(edit.install),
      remove: edit.remove === undefined ? undefined : replace(edit.remove),
    },
  } as const;
});

/** Inspection is read-only. Only setup and a confirmed purge run the corresponding edit. */
export const planGitGlobalIgnore = (host: GitIgnoreHost, chain?: ExcludesDirectoryChainOps) =>
  inspectGitGlobalIgnore(host, chain).pipe(Effect.map(({ plan }) => plan));
