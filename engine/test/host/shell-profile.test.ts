import { describe, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileNotFoundError } from "@lando/sdk/errors";
import { FileSystem } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Option, Stream } from "effect";

import {
  LANDO_SHELLENV_BEGIN,
  defaultShellProfilePath,
  inspectShellenvBlocks,
  installShellProfileBlock,
  landoShellenvBlock,
  shellProfilePath,
} from "../../src/host/shell-profile.ts";
import * as BunFileSystem from "../../src/services/file-system";

const DATA_ROOT = "/opt/lando data";

const install = (profile: string, block: string, userDataRoot = DATA_ROOT) =>
  installShellProfileBlock(profile, block, userDataRoot).pipe(Effect.provide(BunFileSystem.layer));

/** A block as shellenv renders it for `root`: the data-root export, then PATH lines. */
const posixBlock = (path: string, root = DATA_ROOT) =>
  landoShellenvBlock(`export LANDO_USER_DATA_ROOT='${root}'\nexport PATH='${path}':"$PATH"`);

const withTemp = async (run: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), "lando-shell-profile-"));
  try {
    await run(dir);
  } finally {
    await chmod(dir, 0o755);
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * An in-memory FileSystem: `files` maps a path to its text, `directories` maps a path to the
 * device and inode it reports, so two paths can name one directory with nothing on disk.
 */
const memoryFileSystem = (
  files: Map<string, string>,
  directories: Readonly<Record<string, readonly [number, number]>> = {},
) => {
  const missing = (path: string) => Effect.fail(new FileNotFoundError({ message: "missing", path }));
  return Layer.succeed(
    FileSystem,
    FileSystem.of({
      read: () => Stream.empty,
      readText: (path) => {
        const text = files.get(path);
        return text === undefined ? missing(path) : Effect.succeed(text);
      },
      write: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      append: (path, content) =>
        Effect.sync(() => void files.set(path, `${files.get(path) ?? ""}${content}`)),
      writeAtomic: () => Effect.die("unused"),
      exists: (path) => Effect.succeed(files.has(path) || path in directories),
      stat: (path) => {
        const identity = directories[path];
        return identity === undefined
          ? missing(path)
          : Effect.succeed({
              size: 0,
              mtimeMs: 0,
              isFile: false,
              isDirectory: true,
              dev: identity[0],
              ino: identity[1],
            });
      },
      lstat: () => Effect.die("unused"),
      mkdir: () => Effect.void,
      remove: () => Effect.die("unused"),
      readDir: () => Effect.die("unused"),
      readFile: () => Effect.die("unused"),
      writeFile: () => Effect.die("unused"),
    }),
  );
};

describe("installShellProfileBlock", () => {
  test("creates a missing profile and its directories as the invoking user", () =>
    withTemp(async (dir) => {
      // Given a profile path whose parents do not exist yet.
      const profile = join(dir, "new", "nested", ".zshrc");

      // When
      const outcome = await Effect.runPromise(install(profile, landoShellenvBlock("export A=1")));

      // Then everything it created belongs to this user, not root.
      expect(outcome).toBe("appended");
      const uid = process.getuid?.();
      for (const path of [join(dir, "new"), join(dir, "new", "nested"), profile]) {
        expect((await stat(path)).uid).toBe(uid ?? 0);
      }
      expect(await readFile(profile, "utf8")).toBe(`\n${landoShellenvBlock("export A=1")}\n`);
    }));

  test("appends once and keeps the user's existing lines", () =>
    withTemp(async (dir) => {
      const profile = join(dir, ".bashrc");
      const original = "# >>> LANDO shellenv >>>\nexport PATH=/lando3:$PATH\n# <<< LANDO shellenv <<<\n";
      await writeFile(profile, original);

      await Effect.runPromise(install(profile, posixBlock("/new/bin")));
      const second = await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      const content = await readFile(profile, "utf8");
      expect(second).toBe("present");
      expect(content).toStartWith(`${original}\n${LANDO_SHELLENV_BEGIN}\n`);
      expect(content.split(LANDO_SHELLENV_BEGIN)).toHaveLength(2);
    }));

  test("replaces this data root's stale block where it stands", () =>
    withTemp(async (dir) => {
      // Given a profile whose block names a directory Lando no longer installs into.
      const profile = join(dir, ".bashrc");
      await writeFile(profile, `# before\n${posixBlock("/old/bin")}\n# after\n`);

      // When setup installs the current block twice.
      const first = await Effect.runPromise(install(profile, posixBlock("/new/bin")));
      const second = await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      // Then the one block is current, in place, and the second run changes nothing.
      expect([first, second]).toEqual(["refreshed", "present"]);
      expect(await readFile(profile, "utf8")).toBe(`# before\n${posixBlock("/new/bin")}\n# after\n`);
    }));

  test.each([
    ["fish", `set -gx LANDO_USER_DATA_ROOT '${DATA_ROOT}'`],
    ["csh", `setenv LANDO_USER_DATA_ROOT '${DATA_ROOT}';`],
  ])("recognizes its own stale %s block", (_shell, assignment) =>
    withTemp(async (dir) => {
      const profile = join(dir, "profile");
      await writeFile(profile, `${landoShellenvBlock(`${assignment}\n# stale`)}\n`);

      const outcome = await Effect.runPromise(install(profile, landoShellenvBlock(assignment)));

      expect(outcome).toBe("refreshed");
      expect(await readFile(profile, "utf8")).toBe(`${landoShellenvBlock(assignment)}\n`);
    }),
  );

  test("collapses repeated blocks for this data root into the current one", () =>
    withTemp(async (dir) => {
      const profile = join(dir, ".zshrc");
      await writeFile(profile, `${posixBlock("/old/bin")}\nalias l=ls\n${posixBlock("/older/bin")}\n`);

      const outcome = await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      expect(outcome).toBe("refreshed");
      expect(await readFile(profile, "utf8")).toBe(`${posixBlock("/new/bin")}\nalias l=ls\n`);
    }));

  test("owns a block whose data root names the same directory through another path", () =>
    withTemp(async (dir) => {
      // Given a block written through a link to the data root.
      const root = join(dir, "lando");
      const link = join(dir, "link");
      await mkdir(root);
      await symlink(root, link);
      const profile = join(dir, ".bashrc");
      await writeFile(profile, `# keep\n${posixBlock("/old/bin", link)}\n`);

      const outcome = await Effect.runPromise(install(profile, posixBlock("/new/bin", root), root));

      expect(outcome).toBe("refreshed");
      expect(await readFile(profile, "utf8")).toBe(`# keep\n${posixBlock("/new/bin", root)}\n`);
    }));

  test("leaves an edit made after the read in place and reports the conflict", () =>
    withTemp(async (dir) => {
      // Given a stale block, and another writer that saves the profile right after Lando reads it.
      const profile = join(dir, ".bashrc");
      await writeFile(profile, `${posixBlock("/old/bin")}\n`);
      const editedAfterRead = Layer.effect(
        FileSystem,
        Effect.map(FileSystem, (fs) =>
          FileSystem.of({
            ...fs,
            readText: (path) =>
              fs
                .readText(path)
                .pipe(Effect.tap(() => Effect.promise(() => appendFile(path, "alias l=ls\n")))),
          }),
        ),
      ).pipe(Layer.provide(BunFileSystem.layer));

      // When setup refreshes the block.
      const exit = await Effect.runPromiseExit(
        installShellProfileBlock(profile, posixBlock("/new/bin"), DATA_ROOT).pipe(
          Effect.provide(editedAfterRead),
        ),
      );

      // Then it fails as a conflict and the other writer's version survives.
      expect(Exit.isFailure(exit) && Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe(
        "ShellProfileChangedError",
      );
      expect(await readFile(profile, "utf8")).toBe(`${posixBlock("/old/bin")}\nalias l=ls\n`);
    }));

  test.skipIf(process.getuid?.() === 0)(
    "keeps the whole profile when the refreshed copy cannot be staged beside it",
    () =>
      withTemp(async (dir) => {
        // Given a writable profile in a directory the user cannot add files to.
        const home = join(dir, "home");
        await mkdir(home);
        const profile = join(home, ".bashrc");
        const original = `# keep\n${posixBlock("/old/bin")}\n`;
        await writeFile(profile, original);
        await chmod(home, 0o555);

        const exit = await Effect.runPromiseExit(install(profile, posixBlock("/new/bin")));
        await chmod(home, 0o755);

        // Then the refresh fails and the profile is exactly what it was.
        expect(Exit.isFailure(exit)).toBe(true);
        expect(await readFile(profile, "utf8")).toBe(original);
        expect(await readdir(home)).toEqual([".bashrc"]);
      }),
  );

  test("leaves a block for another directory alone, as the FileSystem reports it", async () => {
    const original = `${posixBlock("/old/bin", "/other")}\n`;
    const files = new Map([["/home/me/.bashrc", original]]);
    const layer = memoryFileSystem(files, { [DATA_ROOT]: [1, 7], "/other": [1, 8] });

    const outcome = await Effect.runPromise(
      installShellProfileBlock("/home/me/.bashrc", posixBlock("/new/bin"), DATA_ROOT).pipe(
        Effect.provide(layer),
      ),
    );

    expect(outcome).toBe("foreign");
    expect(files.get("/home/me/.bashrc")).toBe(original);
  });

  test("leaves the entire profile unchanged when a block has nested markers", () =>
    withTemp(async (dir) => {
      const profile = join(dir, ".bashrc");
      const original = `# before\n${LANDO_SHELLENV_BEGIN}\n# user text\n${posixBlock("/old/bin")}\n# after\n`;
      await writeFile(profile, original);
      expect(await Effect.runPromise(install(profile, posixBlock("/new/bin")))).toBe("malformed");
      expect(await readFile(profile, "utf8")).toBe(original);
    }));

  test("leaves another data root's block alone and adds none beside it", () =>
    withTemp(async (dir) => {
      const profile = join(dir, ".bashrc");
      const original = `${posixBlock("/other/bin", "/opt/other lando")}\n`;
      await writeFile(profile, original);

      const outcome = await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      expect(outcome).toBe("foreign");
      expect(await readFile(profile, "utf8")).toBe(original);
    }));

  test("never rewrites this data root's block into another syntax", () =>
    withTemp(async (dir) => {
      // Given ~/.profile holding this data root's block in POSIX syntax, and a fish block to write.
      const profile = join(dir, ".profile");
      const original = `# before\n${posixBlock("/old/bin")}\n# after\n`;
      await writeFile(profile, original);
      const fishBlock = landoShellenvBlock(
        `set -gx LANDO_USER_DATA_ROOT '${DATA_ROOT}'\nset -gx PATH /new/bin $PATH`,
      );

      const outcome = await Effect.runPromise(install(profile, fishBlock));

      expect(outcome).toBe("other-syntax");
      expect(await readFile(profile, "utf8")).toBe(original);
    }));

  test("adds no block beside one whose data root it cannot read", () =>
    withTemp(async (dir) => {
      const profile = join(dir, ".bashrc");
      const original = `# before\n${landoShellenvBlock('export LANDO_USER_DATA_ROOT="$HOME/lando"')}\n# after\n`;
      await writeFile(profile, original);

      const outcome = await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      expect(outcome).toBe("unrecognized");
      expect(await readFile(profile, "utf8")).toBe(original);
    }));

  test("refreshes a symlinked profile through the link", () =>
    withTemp(async (dir) => {
      // Given a profile that links into a dotfiles checkout.
      const target = join(dir, "dotfiles-bashrc");
      await writeFile(target, `${posixBlock("/old/bin")}\n`, { mode: 0o600 });
      const profile = join(dir, ".bashrc");
      await symlink(target, profile);

      await Effect.runPromise(install(profile, posixBlock("/new/bin")));

      // Then the link survives and its target, with its mode, holds the new block.
      expect((await lstat(profile)).isSymbolicLink()).toBe(true);
      expect(await readFile(target, "utf8")).toBe(`${posixBlock("/new/bin")}\n`);
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    }));

  test.skipIf(process.getuid?.() === 0)(
    "reports a profile linked to a file the user cannot write, without writing it",
    () =>
      withTemp(async (dir) => {
        // Given a symlink to a read-only target.
        const target = join(dir, "locked");
        await writeFile(target, "keep\n");
        await chmod(target, 0o444);
        const profile = join(dir, "profile-link");
        await symlink(target, profile);

        // When
        const exit = await Effect.runPromiseExit(install(profile, landoShellenvBlock("export A=1")));

        // Then the write fails with a permission error and the target is unchanged.
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("FilePermissionError");
        }
        expect(await readFile(target, "utf8")).toBe("keep\n");
      }),
  );
});

describe("inspectShellenvBlocks", () => {
  test("changes nothing in a profile with no shellenv markers", () => {
    expect(inspectShellenvBlocks("export FOO=1\n", () => true)).toEqual({
      content: "export FOO=1\n",
      found: false,
      manual: false,
      foreignRoots: [],
      stripped: false,
    });
  });

  test("leaves an opening marker with no closing one for manual cleanup", () => {
    const content = `${LANDO_SHELLENV_BEGIN}\nexport FOO=1\n`;
    expect(inspectShellenvBlocks(content, () => true)).toEqual({
      content,
      found: true,
      manual: true,
      foreignRoots: [],
      stripped: false,
    });
  });
});

describe("defaultShellProfilePath", () => {
  const home = "/home/me";

  for (const shell of ["ksh", "ksh93", "mksh"]) {
    const executable = Bun.which(shell);
    test.skipIf(executable === null).each([
      ["the ENV profile", { ENV: "custom profile" }],
      ["its default profile without ENV", {}],
    ] as const)(`${shell} loads the profile setup selects at interactive startup: %s`, (_case, extra) =>
      withTemp(async (dir) => {
        if (executable === null) return;
        const env = {
          HOME: dir,
          SHELL: executable,
          ...("ENV" in extra ? { ENV: join(dir, extra.ENV) } : {}),
        };
        const profile = await Effect.runPromise(
          shellProfilePath(env).pipe(Effect.provide(BunFileSystem.layer)),
        );
        await Effect.runPromise(install(profile, posixBlock("/selected/bin")));
        const { ENV: _hostEnv, ...hostEnv } = process.env;
        const child = Bun.spawn([executable, "-i", "-c", 'printf "%s" "$LANDO_USER_DATA_ROOT"'], {
          env: { ...hostEnv, ...env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
        expect(await new Response(child.stdout).text()).toBe(DATA_ROOT);
        expect(await child.exited).toBe(0);
      }),
    );
  }

  test.each([
    ["/usr/bin/fish", {}, "/home/me/.config/fish/config.fish"],
    ["/usr/bin/fish", { XDG_CONFIG_HOME: "/home/me/.xdg" }, "/home/me/.xdg/fish/config.fish"],
    ["/bin/ksh", {}, "/home/me/.kshrc"],
    ["/bin/ksh93", {}, "/home/me/.kshrc"],
    ["/bin/mksh", {}, "/home/me/.mkshrc"],
    ["/bin/mksh", { ENV: "/home/me/custom profile" }, "/home/me/custom profile"],
    ["/bin/ksh", { ENV: "$HOME/custom" }, "/home/me/.kshrc"],
    ["/bin/csh", {}, "/home/me/.cshrc"],
    ["/bin/sh", {}, "/home/me/.profile"],
  ])("selects the startup file %s reads", (shell, env, expected) => {
    expect(defaultShellProfilePath({ HOME: home, SHELL: shell, ...env }, () => true)).toBe(expected);
  });

  test("uses ~/.tcshrc for tcsh only when it already exists", () => {
    // tcsh ignores ~/.cshrc once ~/.tcshrc exists, so Lando never creates one.
    const env = { HOME: home, SHELL: "/bin/tcsh" };
    expect(defaultShellProfilePath(env, () => false)).toBe("/home/me/.cshrc");
    expect(defaultShellProfilePath(env, (path) => path === "/home/me/.tcshrc")).toBe("/home/me/.tcshrc");
  });

  test("asks the FileSystem whether ~/.tcshrc exists", async () => {
    const env = { HOME: home, SHELL: "/bin/tcsh" };
    const select = (files: Map<string, string>) =>
      Effect.runPromise(shellProfilePath(env).pipe(Effect.provide(memoryFileSystem(files))));

    expect(await select(new Map())).toBe("/home/me/.cshrc");
    expect(await select(new Map([["/home/me/.tcshrc", ""]]))).toBe("/home/me/.tcshrc");
  });
});
