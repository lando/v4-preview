import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import type { ProcessStreamEvent } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { completeCommits } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import {
  type InertGitHost,
  alternateObjects,
  gitBytes,
  gitExitError,
  gitFs,
  oid,
  stagePath,
  writeGitPayload,
} from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import type { PinnedGit } from "./worktree-pin.ts";

export const transferRef = (at: number) => `refs/lando/transfer/${at}`;
export const byteLimit = (bytes: number) => Number.isSafeInteger(bytes) && bytes >= 0;

// Looking up loose objects can allocate a 1 MiB Git memory-pool block even for a tiny pack.
const minimumPackAllocationBytes = 1024 * 1024;
// Git for Windows reads the limit into 32 bits and stops at a larger one.
const maximumAllocationLimit = 2 ** 32 - 1;

export const discardPayload = (path: string) =>
  gitFs(() => rm(path, { force: true }), "Could not discard the incomplete Git payload.").pipe(Effect.ignore);

export const stageBundle = Effect.fnUntraced(function* (
  host: InertGitHost,
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
) {
  const path = yield* stagePath(host, "bundle");
  const events = Stream.concat(
    Stream.fromAsyncIterable(source, () =>
      repositoryError("invalid-bundle", "Could not read the uploaded Git bundle."),
    ).pipe(Stream.map((chunk): ProcessStreamEvent => ({ kind: "stdout", chunk }))),
    Stream.make({ exitCode: 0 }),
  );
  return yield* Effect.scoped(writeGitPayload(events, { path, maxBytes }, "invalid-bundle")).pipe(
    Effect.onExit((exit) => (exit._tag === "Failure" ? discardPayload(path) : Effect.void)),
  );
});

const bundleHeader = Effect.fnUntraced(function* (
  payload: { readonly path: string; readonly bytes: number },
  expected: { readonly commits: readonly string[]; readonly format: "sha1" | "sha256" },
) {
  const limit = Math.min(1024 * 1024, payload.bytes);
  const bytes = yield* gitFs(
    async () => {
      const file = await open(payload.path, "r");
      try {
        const bytes = Buffer.alloc(limit);
        const read = await file.read(bytes, 0, limit, 0);
        return bytes.subarray(0, read.bytesRead);
      } finally {
        await file.close();
      }
    },
    "Could not read the bundle header.",
    "invalid-bundle",
  );
  const blank = bytes.indexOf("\n\n");
  const invalid = repositoryError(
    "invalid-bundle",
    "The bundle does not advertise exactly the requested commits and transfer refs.",
  );
  if (blank < 0 || !bytes.subarray(blank + 2, blank + 6).equals(Buffer.from("PACK"))) return yield* invalid;
  const [signature, ...lines] = bytes.subarray(0, blank).toString("latin1").split("\n");
  if (signature === "# v3 git bundle") {
    if (lines.shift() !== `@object-format=${expected.format}`) return yield* invalid;
  } else if (signature !== "# v2 git bundle" || expected.format !== "sha1") return yield* invalid;
  const advertised = expected.commits.map((commit, at) => `${commit} ${transferRef(at)}`);
  if (lines.splice(-advertised.length).join("\n") !== advertised.join("\n")) return yield* invalid;
  const prerequisites = new Set<string>();
  const length = expected.format === "sha256" ? 64 : 40;
  for (const line of lines) {
    const id = line.slice(1, length + 1);
    if (!line.startsWith("-") || line[length + 1] !== " " || !oid(id) || prerequisites.has(id))
      return yield* invalid;
    prerequisites.add(id);
  }
  return { start: blank + 2, prerequisites: [...prerequisites] };
});

export const completePack = Effect.fnUntraced(function* (
  host: InertGitHost,
  repo: PinnedGit,
  input: {
    readonly path: string;
    readonly bytes: number;
    readonly commits: readonly [string, ...string[]];
    readonly maxExpandedBytes: number;
  },
) {
  const format = repo.objectFormat;
  if (input.commits.some(({ length }) => length !== (format === "sha256" ? 64 : 40)))
    return yield* repositoryError(
      "invalid-bundle",
      "An advertised commit does not match the repository's object format.",
    );
  const header = yield* bundleHeader(input, { commits: input.commits, format });
  const view = yield* openWorktreeView(host, repo, { head: input.commits[0] });
  if (!(yield* completeCommits(view.git, header.prerequisites)))
    return yield* repositoryError("base-missing", "A bundle prerequisite is not present with all its files.");
  const packGit = repo.git({
    GIT_DIR: view.dir,
    GIT_WORK_TREE: repo.pin.root,
    XDG_CONFIG_HOME: join(view.dir, "xdg"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects(repo.pin.commonDir),
    GIT_INDEX_FILE: join(view.dir, "index"),
    ...(input.maxExpandedBytes > maximumAllocationLimit
      ? {}
      : { GIT_ALLOC_LIMIT: String(Math.max(minimumPackAllocationBytes, input.maxExpandedBytes)) }),
  });
  const packed = yield* packGit.run(
    [
      "-c",
      "transfer.fsckObjects=true",
      "-c",
      "core.bigFileThreshold=8m",
      "index-pack",
      "--stdin",
      "--fix-thin",
      "--strict",
      `--max-input-size=${input.bytes}`,
    ],
    { stdinStream: Bun.file(input.path).slice(header.start).stream() },
  );
  if (
    packed.exitCode !== 0 &&
    /^(?:fatal|error): attempting to allocate \d+ over limit \d+\r?$/mu.test(packed.stderr)
  )
    return yield* gitExitError(packed, "Git exceeded the quarantine pack allocation limit.", "too-large");
  if (
    packed.exitCode !== 0 &&
    ((header.prerequisites.length !== 0 &&
      /unresolved delta|did not receive expected object|could not find/i.test(packed.stderr)) ||
      // Git compares an object it receives with the one the repository has.
      /cannot read existing object|(?:loose|packed) object .+ is corrupt/.test(packed.stderr))
  )
    return yield* gitExitError(
      packed,
      "The local repository is missing objects needed by the bundle.",
      "base-missing",
    );
  if (packed.exitCode !== 0)
    return yield* gitExitError(packed, "Git could not verify the bundle's pack.", "invalid-bundle");
  const [, id] = /^pack\t([0-9a-f]{40}|[0-9a-f]{64})\r?\n$/u.exec(packed.stdout) ?? [];
  if (id === undefined)
    return yield* repositoryError("invalid-bundle", "Git did not identify the verified bundle pack.");
  const sizes = yield* gitBytes(view.isolated, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectsize)",
  ]);
  let expanded = 0;
  for (const line of sizes.toString("latin1").split("\n")) {
    if (line === "") continue;
    if (!/^\d+$/u.test(line))
      return yield* repositoryError("invalid-bundle", "Git returned an invalid object size.");
    expanded += Number(line);
    if (expanded > input.maxExpandedBytes)
      return yield* repositoryError("too-large", "The expanded Git bundle exceeds the byte limit.");
  }
  if (!(yield* completeCommits(view.git, input.commits)))
    return yield* repositoryError(
      "invalid-bundle",
      "An advertised commit is not present with all its files.",
    );
  // Prove new history without requiring the receiver to have history behind its prerequisites.
  const connectivity = yield* gitBytes(view.git, [
    "rev-list",
    "--objects",
    "--no-object-names",
    "--missing=print",
    ...input.commits,
    "--not",
    ...header.prerequisites,
    "--",
  ]).pipe(
    mapFailures((error) =>
      error.reason === "git-failed" ? repositoryError("invalid-bundle", error.message) : error,
    ),
  );
  if (
    connectivity
      .toString("latin1")
      .split("\n")
      .some((entry) => entry !== "" && !oid(entry))
  )
    return yield* repositoryError("invalid-bundle", "The bundle's new history is missing objects.");
  return { git: view.git, pack: join(view.dir, "objects", "pack", `pack-${id}.pack`), dir: view.dir };
});
