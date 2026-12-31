import { expect, setDefaultTimeout, test } from "bun:test";
import { exists, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { linkedWorktrees } from "@lando/git/workspace-removal";
import { inspectGitWorktree } from "@lando/git/worktree-inspection";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { makeLandoPaths } from "@lando/paths";
import { HostEnvironment, PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../src/services/git-host.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import {
  ignoredEntries,
  judgeRemoval,
  unmergedRefusal,
} from "../../src/workspaces/local/removal-judgement.ts";

setDefaultTimeout(60_000);

type Repo = {
  readonly parent: string;
  readonly root: string;
  readonly git: (...args: readonly string[]) => string;
  readonly file: (path: string, content?: string) => Promise<void>;
  readonly commit: () => void;
};

const withRepo = async (
  use: (
    repo: Repo & { readonly judge: ReturnType<typeof judging>; readonly run: (line: string) => void },
  ) => Promise<void>,
) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-judge-")));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: parent,
    GIT_CONFIG_NOSYSTEM: "1",
    ...Object.fromEntries(
      ["AUTHOR", "COMMITTER"].flatMap((who) => [
        [`GIT_${who}_NAME`, "Fixture"],
        [`GIT_${who}_EMAIL`, "fixture@example.test"],
      ]),
    ),
  };
  const root = join(parent, "it's a shop");
  const run = (...command: readonly string[]) => {
    const result = Bun.spawnSync([...command], { cwd: parent, env });
    if (!result.success) throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trimEnd();
  };
  const git = (...args: readonly string[]) => run("git", "-C", root, ...args);
  const repo: Repo = {
    parent,
    root,
    git,
    file: async (path, content = `${path}\n`) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    },
    commit: () => {
      git("add", "-A");
      git("commit", "-qm", "step");
    },
  };
  try {
    await mkdir(root);
    git("init", "-q", "--initial-branch=main");
    await repo.file("src/cart.php", "one\n");
    await repo.file("README.md", "one\n");
    repo.commit();
    await use({ ...repo, judge: judging(repo, env), run: (line) => void run("bash", "-c", line) });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
};

const judging = ({ parent, root }: Repo, env: Record<string, string>) => {
  let used = 0;
  return async (confirmed: readonly string[] = []) => {
    used++;
    const paths = makeLandoPaths({
      userDataRoot: join(parent, "data"),
      userCacheRoot: join(parent, "cache"),
      userConfRoot: join(parent, "config"),
      systemPluginRoot: join(parent, "system"),
    });
    const facts = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* makeEngineGitHost();
        const pin = yield* pinGitWorktree(host, root);
        return { inspection: yield* inspectGitWorktree(host, pin), linked: yield* linkedWorktrees(pin) };
      }).pipe(
        Effect.provideService(HostEnvironment, env),
        Effect.provideService(PathsService, paths),
        Effect.provide(BunProcessRunner.layer),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );
    const sparse = await Bun.file(join(root, ".git", "info", "sparse-checkout")).exists();
    return {
      ...facts,
      refusal: judgeRemoval(
        { ...facts, sparse },
        {
          name: "fix-cart",
          root,
          saved: join(parent, used === 1 ? "saved" : `saved-${used}`),
          kept: join(parent, "kept"),
        },
        confirmed,
      ),
    };
  };
};

const nested = (repo: Repo, path: string, commit = true) => {
  const folder = join(repo.root, path);
  repo.git("init", "-q", folder);
  if (commit) repo.git("-C", folder, "commit", "-q", "--allow-empty", "-m", "own work");
};

const submodule = async (repo: Repo) => {
  const lib = join(repo.parent, "lib");
  repo.git("init", "-q", lib);
  repo.git("-C", lib, "commit", "-q", "--allow-empty", "-m", "library");
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "lib/payments");
  repo.commit();
};

const conflict = async (repo: Repo) => {
  repo.git("switch", "-qc", "side");
  await repo.file("README.md", "side\n");
  repo.commit();
  await repo.file("README.md", "side 2\n");
  repo.commit();
  repo.git("switch", "-q", "main");
  await repo.file("README.md", "main\n");
  repo.commit();
};
/** The command stops at a conflict, which Git reports as a failure. */
const stops = (repo: Repo, ...args: readonly string[]) => expect(() => repo.git(...args)).toThrow();

type Refusal = readonly [reason: string, items: readonly string[]];
const refusals: readonly {
  readonly label: string;
  readonly arrange: (repo: Repo) => Promise<void> | void;
  /** Each refusal in turn, when the person runs what the one before it printed. */
  readonly refused: readonly Refusal[];
  readonly after?: (repo: Repo) => Promise<void> | void;
}[] = [
  {
    label: "changed and untracked files",
    arrange: async (repo) => {
      await repo.file("src/cart.php", "two\n");
      await repo.file("notes/a file.txt");
    },
    refused: [["dirty", ["src/cart.php", "notes"]]],
    after: (repo) => expect(repo.git("show", "HEAD:notes/a file.txt")).toBe("notes/a file.txt"),
  },
  {
    label: "untracked files alone",
    arrange: (repo) => repo.file("notes.txt"),
    refused: [["untracked", ["notes.txt"]]],
  },
  {
    label: "a merge conflict",
    arrange: async (repo) => {
      await conflict(repo);
      stops(repo, "merge", "side");
    },
    refused: [["dirty", ["README.md"]]],
  },
  {
    label: "a rebase that stopped",
    arrange: async (repo) => {
      await conflict(repo);
      stops(repo, "rebase", "side");
    },
    refused: [["dirty", ["README.md"]]],
    after: (repo) => expect(repo.git("branch", "--show-current")).toBe("main"),
  },
  {
    label: "a cherry-pick of several commits that stopped",
    arrange: async (repo) => {
      await conflict(repo);
      stops(repo, "cherry-pick", "side~1", "side");
    },
    refused: [["dirty", ["README.md"]]],
  },
  {
    label: "a sequence of picks after the first one was committed",
    arrange: async (repo) => {
      await conflict(repo);
      stops(repo, "cherry-pick", "side~1", "side");
      repo.commit();
    },
    refused: [["dirty", []]],
  },
  {
    label: "a revert that stopped",
    arrange: async (repo) => {
      await conflict(repo);
      stops(repo, "revert", "--no-edit", "side~1");
    },
    refused: [["dirty", ["README.md"]]],
  },
  {
    label: "a patch series that stopped",
    arrange: async (repo) => {
      await conflict(repo);
      const patches = join(repo.parent, "patches");
      repo.git("format-patch", "-q", "-1", "side", "-o", patches);
      const [patch = ""] = await readdir(patches);
      stops(repo, "am", join(patches, patch));
    },
    refused: [["dirty", []]],
  },
  {
    label: "a bisect with edits that Git would not carry over",
    arrange: async (repo) => {
      for (const content of ["two\n", "three\n", "four\n"]) {
        await repo.file("README.md", content);
        repo.commit();
      }
      repo.git("bisect", "start", "HEAD", "HEAD~3");
      await repo.file("README.md", "edited\n");
    },
    refused: [["dirty", ["README.md"]]],
    after: (repo) => {
      expect(repo.git("show", "stash@{0}:README.md")).toBe("edited");
      expect(repo.git("branch", "--show-current")).toBe("main");
    },
  },
  {
    label: "files that index flags hide",
    arrange: async (repo) => {
      repo.git("update-index", "--skip-worktree", "README.md");
      repo.git("update-index", "--assume-unchanged", "src/cart.php");
      await repo.file("README.md", "two\n");
      await repo.file("src/cart.php", "two\n");
    },
    refused: [["dirty", ["README.md", "src/cart.php"]]],
    after: (repo) => expect(repo.git("show", "HEAD:README.md")).toBe("two"),
  },
  {
    label: "files outside a sparse checkout",
    arrange: async (repo) => {
      repo.git("sparse-checkout", "set", "src");
      await repo.file("docs/new.md");
    },
    refused: [["untracked", ["docs"]]],
  },
  {
    label: "decrypted files of another filter",
    arrange: async (repo) => {
      await repo.file(".gitattributes", "*.env filter=vault\n");
      repo.git("config", "filter.vault.clean", "tr a-z A-Z");
      repo.git("config", "filter.vault.smudge", "tr A-Z a-z");
      repo.git("config", "filter.vault.required", "true");
      await repo.file("prod.env", "secret\n");
      repo.commit();
    },
    refused: [["dirty", ["prod.env"]]],
    after: async (repo) => expect(await Bun.file(join(repo.root, "prod.env")).text()).toBe("SECRET\n"),
  },
  {
    label: "repositories inside the workspace",
    arrange: async (repo) => {
      nested(repo, "src/acme");
      nested(repo, "vendor/empty", false);
      nested(repo, "src/acme/deeper");
      repo.git("init", "-q", "--bare", join(repo.root, "mirror.git"));
    },
    refused: [["untracked", ["mirror.git", "src/acme", "vendor/empty"]]],
    after: async (repo) =>
      expect((await readdir(join(repo.parent, "saved"))).sort()).toEqual([
        "mirror.git",
        "src-acme",
        "vendor-empty",
      ]),
  },
  {
    label: "a repository around tracked files",
    arrange: (repo) => nested(repo, "src"),
    refused: [["untracked", ["src/.git"]]],
    after: async (repo) => {
      expect(await readdir(join(repo.parent, "saved"))).toEqual(["src.git"]);
      expect(repo.git("status", "--porcelain")).toBe("");
    },
  },
  {
    label: "a populated submodule",
    arrange: submodule,
    refused: [["submodule", ["lib/payments"]]],
    after: async (repo) => {
      expect((await readdir(join(repo.parent, "saved"))).sort()).toEqual(["lib-payments", "modules"]);
      expect(repo.git("status", "--porcelain")).toBe("");
    },
  },
  {
    label: "a deleted submodule folder, whose data is still there",
    arrange: async (repo) => {
      await submodule(repo);
      await rm(join(repo.root, "lib"), { recursive: true });
    },
    refused: [
      ["submodule", [".git/modules/lib/payments"]],
      ["dirty", ["lib/payments"]],
    ],
  },
  {
    label: "a repository that Git recorded as a submodule without `.gitmodules`",
    arrange: async (repo) => {
      nested(repo, "vendor/acme");
      repo.commit();
    },
    refused: [["submodule", ["vendor/acme"]]],
  },
  {
    label: "files in a submodule folder that was never filled",
    arrange: async (repo) => {
      await submodule(repo);
      await rm(join(repo.root, "lib/payments"), { recursive: true });
      await rm(join(repo.root, ".git/modules"), { recursive: true });
      await repo.file("lib/payments/notes.txt");
    },
    refused: [["untracked", ["lib/payments/notes.txt"]]],
    after: async (repo) =>
      expect(await readdir(join(repo.parent, "saved", "lib-payments"))).toEqual(["notes.txt"]),
  },
  {
    label: "linked worktrees, one locked, one without a folder",
    arrange: async (repo) => {
      for (const name of ["kept", "gone"]) {
        repo.git("worktree", "add", "-q", "--detach", join(repo.parent, name));
        repo.git("worktree", "lock", join(repo.parent, name));
      }
      await rm(join(repo.parent, "gone"), { recursive: true });
    },
    refused: [["linked-worktree", ["gone", "kept"]]],
  },
  {
    label: "a changed `.lando.local.yml`, which Git ignores",
    arrange: async (repo) => {
      await writeFile(join(repo.root, ".git/info/exclude"), ".lando.local.yml\n");
      await repo.file(".lando.local.yml", "mine: true\n");
    },
    refused: [["untracked", [".lando.local.yml"]]],
  },
];

test.each(refusals)("what is printed gets the person past $label", ({ arrange, refused, after }) =>
  withRepo(async (repo) => {
    await arrange(repo);
    const seen: Refusal[] = [];
    while (true) {
      const { refusal } = await repo.judge();
      if (refusal === undefined) break;
      seen.push([refusal.reason, refusal.items]);
      if (seen.length > refused.length) break;
      for (const line of refusal.commands) repo.run(line);
    }
    expect(seen).toEqual([...refused]);
    await after?.(repo);
  }),
);

const odd = '"a" b';
const quoted = String.raw`"\"a\" b"`;
const oddNames: readonly {
  readonly label: string;
  readonly path: string;
  readonly arrange: (repo: Repo) => Promise<void> | void;
}[] = [
  { label: "a nested repository", path: odd, arrange: (repo) => nested(repo, odd) },
  {
    label: "a file that an index flag hides",
    path: odd,
    arrange: async (repo) => {
      await repo.file(odd);
      repo.commit();
      repo.git("update-index", "--skip-worktree", odd);
      await repo.file(odd, "two\n");
    },
  },
  {
    label: "a file of another filter",
    path: odd,
    arrange: async (repo) => {
      await repo.file(".gitattributes", "*b filter=vault\n");
      repo.git("config", "filter.vault.clean", "tr a-z A-Z");
      repo.git("config", "filter.vault.smudge", "tr A-Z a-z");
      repo.git("config", "filter.vault.required", "true");
      await repo.file(odd);
      repo.commit();
    },
  },
  {
    label: "a submodule",
    path: odd,
    arrange: (repo) => {
      nested(repo, odd);
      repo.commit();
    },
  },
];

test.skipIf(process.platform === "win32").each(oddNames)(
  "$label whose name Git has to quote is kept by moving the whole folder",
  ({ arrange, path }) =>
    withRepo(async (repo) => {
      await arrange(repo);
      const { refusal } = await repo.judge();
      expect(refusal?.items).toEqual([quoted]);
      expect(refusal?.message).toEndWith(
        "Git has to quote a name there, so no command can be printed for it. The command below moves the workspace's folder away, so that you keep it and only the rest is removed.",
      );
      expect(refusal?.message.match(/commands? below/gu)).toHaveLength(1);
      expect(refusal?.commands).toHaveLength(1);
      repo.run(refusal?.commands[0] ?? "");
      expect(await exists(join(repo.parent, "kept", path))).toBe(true);
      expect(await exists(repo.root)).toBe(false);
    }),
);

test("a changed file whose name Git has to quote needs no name in the commands", () =>
  withRepo(async (repo) => {
    await repo.file('"quoted" name');
    const { refusal } = await repo.judge();
    for (const line of refusal?.commands ?? []) repo.run(line);
    expect((await repo.judge()).refusal).toBeUndefined();
  }));

test("each reason why a commit cannot come home is a sentence of its own", () => {
  const { message } = unmergedRefusal(
    { name: "fix-cart", root: "/w" },
    { root: "/p", ref: "refs/lando/workspaces/fix-cart" },
    [
      { name: "refs/heads/a", commit: "1" },
      { name: "refs/heads/b", commit: "2" },
    ],
    new Map([
      ["1", "Git rejects it: missing space"],
      ["2", "It is empty."],
    ]),
  );
  expect(message).toContain("refs/heads/a: Git rejects it: missing space. refs/heads/b: It is empty. The");
});

test("only the ignored entries that were agreed to may go, a repository among them by its own name", () =>
  withRepo(async (repo) => {
    await repo.file(".gitignore", "vendor/\n.env\n");
    repo.commit();
    await repo.file(".env");
    await repo.file("vendor/lib.php");
    nested(repo, "vendor/acme");

    const { inspection } = await repo.judge();
    expect(ignoredEntries(inspection)).toEqual({
      entries: [".env", "vendor"],
      repositories: ["vendor/acme"],
    });
    expect((await repo.judge([".env", "vendor"])).refusal).toEqual({
      reason: "ignored",
      message: "Workspace fix-cart has ignored files that would be deleted: vendor/acme.",
      items: ["vendor/acme"],
      commands: [],
    });
    expect((await repo.judge([".env", "vendor", "vendor/acme"])).refusal).toBeUndefined();
  }));

test("a long list is cut in the commands, and the next run names the rest", () =>
  withRepo(async (repo) => {
    const names = Array.from({ length: 25 }, (_, at) => `f${String(at).padStart(2, "0")}`);
    for (const name of names) await repo.file(name, "one\n");
    repo.commit();
    repo.git("update-index", "--skip-worktree", ...names);
    for (const name of names) await repo.file(name, "two\n");

    const { refusal } = await repo.judge();
    expect(refusal?.items).toEqual(names);
    for (const line of refusal?.commands ?? []) repo.run(line);
    expect((await repo.judge()).refusal?.items).toEqual(names.slice(20));
  }));
