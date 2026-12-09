import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { Effect } from "effect";
import { type RunResult, runSource } from "./subprocess-support.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

type RunOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
};

const runCli = (argv: ReadonlyArray<string>, options: RunOptions = {}): Promise<RunResult> =>
  runSource(
    { root: options.cwd ?? repoRoot, ...(options.env === undefined ? {} : { env: options.env }) },
    argv,
  );

const makeAppFixture = async (): Promise<{
  readonly root: string;
  readonly cacheRoot: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cleanup: () => Promise<void>;
}> => {
  const root = await mkdtemp(join(tmpdir(), "lando-this-app-help-"));
  const cacheRoot = join(root, "cache");
  await writeFile(join(root, ".lando.yml"), "name: native-help\n");
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    root,
    cacheRoot,
    env: {
      ...inheritedEnv,
      LANDO_USER_CACHE_ROOT: cacheRoot,
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
};

const writeFreshCache = async (
  fixture: Awaited<ReturnType<typeof makeAppFixture>>,
  commandAliases?: {
    readonly enabled?: boolean;
    readonly disabled?: ReadonlyArray<string>;
    readonly custom?: Readonly<Record<string, string>>;
  },
): Promise<void> => {
  await Effect.runPromise(
    writeAppCommandCacheStrict({
      env: fixture.env,
      landofile: {
        name: "native-help",
        ...(commandAliases === undefined
          ? { commandAliases: { custom: { hi: "app:greet" } } }
          : { commandAliases }),
      },
      entries: [
        {
          id: "app:greet",
          summary: "Echo hello",
          _tag: "Ready",
          sourceKind: "tooling",
          visibility: "public",
          input: emptyToolingInput(),
        },
      ],
      cwd: fixture.root,
      cacheRoot: fixture.cacheRoot,
    }),
  );
};

const sectionBody = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === heading);
  if (start === -1) return "";
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.length === 0 && body.length > 0) break;
    if (line.length > 0 && line === line.toUpperCase() && !line.startsWith(" ")) break;
    body.push(line);
  }
  return body.join("\n");
};

describe("cwd-aware THIS APP overlay", () => {
  test("Given a fresh cache and custom hi alias, when help runs, then THIS APP lists hi and COMMON does not", async () => {
    // Given
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli(["help"], { cwd: fixture.root, env: fixture.env });

      // Then
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("THIS APP");
      expect(result.stdout).toContain("hi");
      expect(sectionBody(result.stdout, "COMMON")).not.toMatch(/(?:^|\s)hi(?:\s|$)/);
      expect(sectionBody(result.stdout, "THIS APP")).toMatch(/(?:^|\s)hi(?:\s|$)/);
    } finally {
      await fixture.cleanup();
    }
  });

  test.each([{ argv: [] }, { argv: ["help"] }, { argv: ["help", "--format=json"] }])(
    "Given an app cwd without a cache, when help runs with $argv, then tooling is rebuilt and listed",
    async ({ argv }: { readonly argv: readonly string[] }) => {
      // Given
      const fixture = await makeAppFixture();
      try {
        await writeFile(
          join(fixture.root, ".lando.yml"),
          "name: native-help\nservices:\n  web:\n    type: nginx\ntooling:\n  greet:\n    service: web\n    cmd: echo hello\n    description: Echo hello\n",
        );
        // When
        const result = await runCli(argv, { cwd: fixture.root, env: fixture.env });

        // Then
        expect(result.exitCode, result.stdout + result.stderr).toBe(0);
        expect(result.stderr).toBe("");
        if (argv.includes("--format=json")) {
          expect(JSON.parse(result.stdout)).toMatchObject({
            ok: true,
            result: {
              toolingMetadata: { status: "fresh" },
              sections: { thisApp: [expect.objectContaining({ canonicalId: "app:greet" })] },
            },
          });
        } else {
          expect(sectionBody(result.stdout, "THIS APP")).toContain("greet");
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test("Given a non-app cwd, when bin/lando.ts --help runs, then THIS APP is omitted", async () => {
    // Given
    const cwd = await mkdtemp(join(tmpdir(), "lando-this-app-none-"));
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    try {
      // When
      const result = await runCli(["--help"], {
        cwd,
        env: {
          ...inheritedEnv,
          LANDO_USER_CACHE_ROOT: join(cwd, "cache"),
          LANDO_USER_DATA_ROOT: join(cwd, "data"),
          LANDO_USER_CONF_ROOT: join(cwd, "conf"),
        },
      });

      // Then
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("COMMON");
      expect(result.stdout).not.toContain("THIS APP");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("Given a fresh cache, when JSON help runs, then thisApp and all include the tooling row", async () => {
    // Given
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli(["help", "--format=json"], { cwd: fixture.root, env: fixture.env });
      const envelope: unknown = JSON.parse(result.stdout);

      // Then
      expect(result.exitCode).toBe(0);
      expect(envelope).toMatchObject({
        apiVersion: "v4",
        command: "cli:help",
        ok: true,
      });
      const resultBody = (
        envelope as {
          result: {
            sections: { thisApp: ReadonlyArray<{ canonicalId: string; source: string }> };
            all: ReadonlyArray<{ canonicalId: string; source: string }>;
          };
        }
      ).result;
      expect(resultBody.sections.thisApp.some((row) => row.canonicalId === "app:greet")).toBe(true);
      expect(resultBody.all.some((row) => row.canonicalId === "app:greet" && row.source === "tooling")).toBe(
        true,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  test("Given a fresh cache, when help targets tooling names, then tooling help renders", async () => {
    // Given
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture);

      // When
      const [hi, greet, canonical] = await Promise.all([
        runCli(["help", "hi"], { cwd: fixture.root, env: fixture.env }),
        runCli(["help", "greet"], { cwd: fixture.root, env: fixture.env }),
        runCli(["help", "app:greet"], { cwd: fixture.root, env: fixture.env }),
      ]);

      // Then
      for (const result of [hi, greet, canonical]) {
        expect(result.exitCode).toBe(0);
        expect(result.stderr).not.toContain("UnknownCommandError");
        expect(result.stdout).toContain("Echo hello");
        expect(result.stdout).toContain("USAGE");
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("Given a conflicting custom alias, when help runs, then COMMON still renders", async () => {
    // Given a readable cache whose commandAliases would fail alias-map resolution
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture, { custom: { "app:start": "app:greet" } });

      // When
      const result = await runCli(["help"], { cwd: fixture.root, env: fixture.env });

      // Then root help still prints; alias-policy errors do not block COMMON
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("COMMON");
      expect(result.stderr).not.toContain("CommandAliasConflictError");
    } finally {
      await fixture.cleanup();
    }
  });
});

import { emptyToolingInput } from "../_support/tooling-input.ts";
