import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withRunnerOwnedTestRoots } from "../../../scripts/test-preload-roots.ts";
import { runSource, sourceCliTestTimeout } from "../cli/subprocess-support.ts";

const rootEnvKeys = [
  "LANDO_USER_DATA_ROOT",
  "LANDO_USER_CACHE_ROOT",
  "LANDO_USER_CONF_ROOT",
  "LANDO_SYSTEM_PLUGIN_ROOT",
] as const;
const repoRoot = resolve(import.meta.dirname, "../../..");
const treePrefix = join(tmpdir(), "lando-test-roots-");
const wrapper = join(repoRoot, "scripts/test-reporters/run-guide-scenarios.ts");

const childEnv = (overrides: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of [...rootEnvKeys, "LANDO_TEST_USE_REAL_ROOTS"]) delete env[key];
  return { ...env, ...overrides };
};

const tempDir = (prefix: string) => {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
};

const writeFixture = (dir: string, name: string, source: string): string => {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
};

const spawn = (cmd: readonly string[], env: NodeJS.ProcessEnv = childEnv()) => {
  const child = Bun.spawnSync([...cmd], { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" });
  const stdout = child.stdout.toString();
  return { exitCode: child.exitCode, stdout, output: `${stdout}\n${child.stderr}` };
};

const printRootSource = `import { test } from "bun:test";
test("print root", () => {
  console.log("ROOT=" + (process.env.LANDO_USER_DATA_ROOT ?? ""));
});
`;

/** Every `ROOT=` line a fixture printed; at least one, each inside a preload tree. */
const printedRoots = (output: string): string[] => {
  const roots = [...output.matchAll(/ROOT=(.+)/g)].map((match) => match[1]?.trim() ?? "");
  expect(roots.length).toBeGreaterThan(0);
  for (const root of roots) expect(root.startsWith(treePrefix)).toBe(true);
  return roots;
};

// Only Linux exposes the full `bun test` invocation, so other hosts keep the tree.
const releasesTree = process.platform === "linux";
const expectReleased = (tree: string): void => {
  expect(existsSync(tree)).toBe(!releasesTree);
  rmSync(tree, { recursive: true, force: true });
};

test("the test preload overrides an inherited telemetry opt-in", () => {
  using dir = tempDir("lando-preload-telemetry-");
  const file = writeFixture(
    dir.path,
    "telemetry.test.ts",
    `import { expect, test } from "bun:test";
test("telemetry is disabled", () => {
  expect(process.env.LANDO_CONFIG__TELEMETRY__ENABLED).toBe("0");
});
`,
  );
  const child = spawn([process.execPath, "test", file], {
    ...process.env,
    LANDO_CONFIG__TELEMETRY__ENABLED: "1",
  });
  expect(child.exitCode, child.output).toBe(0);
});

describe("test preload root teardown", () => {
  test.each([
    { name: "passing", passes: true, source: printRootSource },
    {
      name: "failing",
      passes: false,
      source: `import { test } from "bun:test";
test("fail", () => {
  process.stdout.write("ROOT=" + (process.env.LANDO_USER_DATA_ROOT ?? "") + "\\n");
  throw new Error("boom");
});
`,
    },
  ])("serial $name file removes the tree after exit", ({ passes, source }) => {
    using dir = tempDir("lando-teardown-serial-");
    const child = spawn([process.execPath, "test", writeFixture(dir.path, "serial.test.ts", source)]);
    expect(child.exitCode === 0, child.output).toBe(passes);
    const [root = ""] = printedRoots(child.stdout);
    expectReleased(dirname(root));
  });

  test("two files in one process share a tree until the process exits", () => {
    using dir = tempDir("lando-teardown-two-");
    const first = writeFixture(dir.path, "a.test.ts", printRootSource);
    const second = writeFixture(
      dir.path,
      "b.test.ts",
      `import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "bun:test";
test("second still sees the tree", () => {
  const root = process.env.LANDO_USER_DATA_ROOT ?? "";
  process.stdout.write("ROOT=" + root + "\\n");
  process.stdout.write("PRESENT=" + existsSync(dirname(root)) + "\\n");
});
`,
    );
    const child = spawn([process.execPath, "test", first, second]);
    expect(child.exitCode, child.output).toBe(0);
    const roots = printedRoots(child.stdout);
    const [root = ""] = roots;
    expect(roots).toEqual([root, root]);
    expect(child.stdout).toContain("PRESENT=true");
    expectReleased(dirname(root));
  });

  test("nested bun test does not delete the parent's tree", () => {
    using dir = tempDir("lando-teardown-nested-");
    const inner = writeFixture(dir.path, "inner.test.ts", printRootSource);
    const outer = writeFixture(
      dir.path,
      "outer.test.ts",
      `import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "bun:test";
test("nested child inherits and parent keeps the tree", () => {
  const root = process.env.LANDO_USER_DATA_ROOT ?? "";
  process.stdout.write("ROOT=" + root + "\\n");
  const inner = Bun.spawnSync(${JSON.stringify([process.execPath, "test", inner])}, {
    cwd: ${JSON.stringify(repoRoot)},
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  process.stdout.write(inner.stdout.toString());
  process.stdout.write("STILL=" + existsSync(dirname(root)) + "\\n");
});
`,
    );
    const child = spawn([process.execPath, "test", outer]);
    expect(child.exitCode, child.output).toBe(0);
    const roots = printedRoots(child.stdout);
    const [root = ""] = roots;
    expect(roots).toEqual([root, root]);
    expect(child.stdout).toContain("STILL=true");
    expectReleased(dirname(root));
  });

  test.each([".lando.local.ts", "node_modules"])("preload keeps %s out of its temp tree", (input) => {
    using project = tempDir("lando-preload-project-");
    const nested = join(project.path, "tmp");
    mkdirSync(nested);
    if (input === "node_modules") mkdirSync(join(project.path, input));
    else writeFixture(project.path, input, "export default { name: 'outer' };");
    const child = spawn(
      [
        process.execPath,
        "--preload",
        "./scripts/test-preload.ts",
        "-e",
        'import { tmpdir } from "node:os"; console.log(tmpdir());',
      ],
      childEnv({ TMPDIR: nested, TMP: nested, TEMP: nested }),
    );
    expect(child.exitCode, child.output).toBe(0);
    const tree = child.stdout.trim();
    expect(tree).toContain("lando-test-roots-");
    expect(tree.startsWith(project.path)).toBe(false);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(join(project.path, input))).toBe(true);
    expect(existsSync(nested)).toBe(true);
  });

  test.each(["missing", "file"] as const)(
    "uses a clean temp root when the configured path is a %s entry",
    (kind) => {
      using parent = tempDir("lando-preload-bad-temp-");
      const base = join(parent.path, "configured");
      if (kind === "file") writeFileSync(base, "not a directory");
      const child = spawn(
        [
          process.execPath,
          "--preload",
          "./scripts/test-preload.ts",
          "-e",
          'import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; console.log(mkdtempSync(join(tmpdir(), "fixture-")));',
        ],
        childEnv({ TMPDIR: base, TEMP: base, TMP: base }),
      );
      expect(child.exitCode, child.output).toBe(0);
      const fixture = child.stdout.trim();
      expect(fixture).toContain("lando-test-roots-");
      expect(existsSync(fixture)).toBe(false);
      if (kind === "file") expect(readFileSync(base, "utf8")).toBe("not a directory");
      else expect(existsSync(base)).toBe(false);
    },
  );

  test("caller-set root is never removed", () => {
    using dir = tempDir("lando-teardown-caller-");
    const caller = join(dir.path, "caller");
    mkdirSync(caller);
    const sentinel = join(caller, "keep");
    writeFileSync(sentinel, "stay");
    const file = writeFixture(
      dir.path,
      "caller.test.ts",
      `import { test } from "bun:test";
test("print roots", () => {
  process.stdout.write("ROOT=" + (process.env.LANDO_USER_DATA_ROOT ?? "") + "\\n");
  process.stdout.write("CACHE=" + (process.env.LANDO_USER_CACHE_ROOT ?? "") + "\\n");
});
`,
    );
    const child = spawn([process.execPath, "test", file], childEnv({ LANDO_USER_DATA_ROOT: caller }));
    expect(child.exitCode, child.output).toBe(0);
    expect(child.stdout).toContain(`ROOT=${caller}`);
    expect(existsSync(sentinel)).toBe(true);
    const cache = /CACHE=(.+)/.exec(child.stdout)?.[1]?.trim() ?? "";
    expect(cache.startsWith(treePrefix)).toBe(true);
    expectReleased(dirname(cache));
  });

  test("parallel workers skip deletion so a reused worker keeps the tree", () => {
    using dir = tempDir("lando-teardown-parallel-");
    const record = (name: string) => `import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "bun:test";
test("record root", () => {
  writeFileSync(${JSON.stringify(join(dir.path, name))}, dirname(process.env.LANDO_USER_DATA_ROOT ?? ""));
});
`;
    const first = writeFixture(dir.path, "a.test.ts", record("tree-a"));
    const second = writeFixture(dir.path, "b.test.ts", record("tree-b"));
    const child = spawn([process.execPath, "test", "--parallel=2", first, second]);
    expect(child.exitCode, child.output).toBe(0);
    const trees = new Set(["tree-a", "tree-b"].map((name) => readFileSync(join(dir.path, name), "utf8")));
    for (const tree of trees) {
      expect(tree.startsWith(treePrefix)).toBe(true);
      expect(existsSync(tree)).toBe(true);
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test.each([["--isolate"], ["--rerun-each=2"], ["--bail=1"]])("%s keeps the tree", (flag) => {
    using dir = tempDir("lando-teardown-flag-");
    const first = writeFixture(dir.path, "a.test.ts", printRootSource);
    const second = writeFixture(dir.path, "b.test.ts", printRootSource);
    const child = spawn([process.execPath, "test", flag, first, second]);
    expect(child.exitCode, child.output).toBe(0);
    // --isolate gives each file a fresh env and so its own tree; remove every one.
    const trees = new Set(printedRoots(child.stdout).map((root) => dirname(root)));
    for (const tree of trees) {
      expect(existsSync(tree)).toBe(true);
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test("guide wrapper removes its owned tree after the child is reaped", () => {
    using dir = tempDir("lando-teardown-wrapper-");
    const child = spawn([
      process.execPath,
      wrapper,
      writeFixture(dir.path, "guide.test.ts", printRootSource),
    ]);
    expect(child.exitCode, child.output).toBe(0);
    const [root = ""] = printedRoots(child.output);
    expect(existsSync(dirname(root))).toBe(false);
  });

  test("a focused test run leaves no harness or helper directories outside its owned tree", async () => {
    using dir = tempDir("lando-teardown-fixtures-");
    const env = childEnv({ TMPDIR: dir.path, TMP: dir.path, TEMP: dir.path });
    await withRunnerOwnedTestRoots({ env, live: false }, (childEnv) => {
      const child = spawn(
        [
          process.execPath,
          "test",
          "engine/test/operations/start-readiness-retention.test.ts",
          "engine/test/operations/destroy-progress-topology.test.ts",
          "container-runtime/test/exec-supervision.test.ts",
        ],
        { ...childEnv },
      );
      expect(child.exitCode, child.output).toBe(0);
      expect(child.output).toMatch(/[1-9]\d* pass\b/);
      return Promise.resolve();
    });
    expect(readdirSync(dir.path)).toEqual([]);
  }, 30_000);
});

describe("runner-owned test roots", () => {
  const rootsOf = (env: Readonly<Record<string, string | undefined>>) => rootEnvKeys.map((key) => env[key]);

  test.each([false, true])(
    "a project temp directory isolates empty fixtures without hiding real ancestors (symlink: %s)",
    async (viaLink) => {
      using project = tempDir("lando-parent-app-");
      using links = tempDir("lando-parent-app-link-");
      const landofile = writeFixture(project.path, ".lando.yml", "name: parent-fixture\n");
      const nested = join(project.path, "nested");
      mkdirSync(nested);
      const temp = viaLink ? join(links.path, "project-tmp") : nested;
      if (viaLink) symlinkSync(nested, temp, process.platform === "win32" ? "junction" : "dir");
      const env = childEnv({ TMPDIR: temp, TEMP: temp, TMP: temp });
      const tree = await withRunnerOwnedTestRoots({ env, live: false }, async (child) => {
        const base = child.TMPDIR;
        if (!base) throw new Error("missing fixture temp directory");
        const root = mkdtempSync(join(base, "empty-"));
        const outside = await runSource({ root, env: child }, ["app:config"]);
        expect(outside.exitCode).toBe(1);
        expect(outside.stderr).toContain("No .lando.yml or .lando.ts found");
        expect(outside.stderr).toContain("lando init");
        expect(outside.stderr).not.toContain(".lando.stop");
        const inside = await runSource({ root: nested, env: child }, ["app:config", "--format", "json"]);
        expect(inside.exitCode, inside.stderr).toBe(0);
        expect(JSON.parse(inside.stdout).result.landofile.name).toBe("parent-fixture");
        return base;
      });
      expect(env.TMPDIR).toBe(temp);
      expect(existsSync(tree)).toBe(false);
      expect(readFileSync(landofile, "utf8")).toBe("name: parent-fixture\n");
      expect(existsSync(nested)).toBe(true);
    },
    sourceCliTestTimeout(2),
  );

  test("a clean symlinked temp directory keeps the configured path spelling", async () => {
    using parent = tempDir("lando-preload-clean-link-");
    const real = join(parent.path, "real");
    const link = join(parent.path, "linked");
    mkdirSync(real);
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");

    const env = childEnv({ TMPDIR: link, TMP: link, TEMP: link });
    const tree = await withRunnerOwnedTestRoots({ env, live: false }, async (child) => {
      const tree = dirname(child.LANDO_USER_DATA_ROOT ?? "");
      expect(dirname(tree)).toBe(link);
      expect(child.TMPDIR).toBe(link);
      expect(existsSync(tree)).toBe(true);
      return tree;
    });
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(real)).toBe(true);
  });

  test("nested runners reuse the Git configuration in a fallback temp root", async () => {
    using parent = tempDir("lando-runner-git-fallback-");
    const missing = join(parent.path, "missing");
    const env = childEnv({ TMPDIR: missing, TMP: missing, TEMP: missing });
    const root = await withRunnerOwnedTestRoots({ env, live: false }, async (child) => {
      const root = child.TMPDIR;
      if (!root) throw new Error("missing fallback temp directory");
      const config = join(root, "gitconfig");
      expect(child.GIT_CONFIG_GLOBAL).toBe(config);
      expect(readFileSync(config, "utf8")).toBe("[core]\n\texcludesFile =\n");
      await withRunnerOwnedTestRoots({ env: child, live: false }, async (nested) => {
        expect(nested.GIT_CONFIG_GLOBAL).toBe(config);
        expect(nested.XDG_CONFIG_HOME).toBe(join(root, "xdg"));
      });
      expect(existsSync(config)).toBe(true);
      return root;
    });
    expect(existsSync(root)).toBe(false);
  });

  test("a generic data root fills the caller-owned slot", async () => {
    using caller = tempDir("lando-runner-caller-");
    const env = childEnv({ LANDO_CONFIG__USER_DATA_ROOT: caller.path });
    await withRunnerOwnedTestRoots({ env, live: false }, async (child) => {
      expect(child.LANDO_USER_DATA_ROOT).toBeUndefined();
      expect(child.LANDO_CONFIG__USER_DATA_ROOT).toBe(caller.path);
      expect(child.LANDO_USER_CACHE_ROOT).toBeDefined();
    });
  });

  test("fills only unset keys under one tree that lasts until run settles, then removes it", async () => {
    using caller = tempDir("lando-runner-caller-");
    const env = { ...childEnv(), LANDO_USER_DATA_ROOT: caller.path };
    const seen = await withRunnerOwnedTestRoots({ env, live: false }, async (child) => ({
      roots: rootsOf(child),
      present: existsSync(dirname(child.LANDO_USER_CACHE_ROOT ?? "")),
    }));
    const [data, ...filled] = seen.roots;
    expect(data).toBe(caller.path);
    const trees = new Set(filled.map((root) => dirname(root ?? "")));
    expect(trees.size).toBe(1);
    const [tree = ""] = trees;
    expect(tree.startsWith(treePrefix)).toBe(true);
    expect(seen.present).toBe(true);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(caller.path)).toBe(true);
    expect(rootsOf(env)).toEqual([caller.path, undefined, undefined, undefined]);
  });

  test("removes the tree when run rejects", async () => {
    let tree = "";
    const failed = withRunnerOwnedTestRoots({ env: childEnv(), live: false }, async (child) => {
      tree = dirname(child.LANDO_USER_DATA_ROOT ?? "");
      throw new Error("child failed");
    });
    await expect(failed).rejects.toThrow("child failed");
    expect(tree.startsWith(treePrefix)).toBe(true);
    expect(existsSync(tree)).toBe(false);
  });

  test.each([
    { name: "a live run", env: childEnv(), live: true },
    { name: "LANDO_TEST_USE_REAL_ROOTS=1", env: childEnv({ LANDO_TEST_USE_REAL_ROOTS: "1" }), live: false },
    {
      name: "caller-set roots",
      env: childEnv(Object.fromEntries(rootEnvKeys.map((key) => [key, join(tmpdir(), "caller", key)]))),
      live: false,
    },
  ])("hands $name its roots unchanged", async ({ env, live }) => {
    const roots = await withRunnerOwnedTestRoots({ env, live }, async (child) => rootsOf(child));
    expect(roots).toEqual(rootsOf(env));
  });
});
