import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { Effect } from "effect";

const repoRoot = resolve(import.meta.dirname, "../../..");
const sourceCli = resolve(repoRoot, "core/bin/lando.ts");
const runCliPath = resolve(repoRoot, "core/src/cli/run.ts");

type RunResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

const run = async (
  command: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string>,
): Promise<RunResult> => {
  const process = Bun.spawn({ cmd: [...command], cwd, env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const envelope = (output: string): Record<string, unknown> => {
  const line = output
    .split("\n")
    .map((entry) => entry.trim())
    .findLast((entry) => entry.startsWith("{") && entry.endsWith("}"));
  if (line === undefined) throw new Error("Expected a JSON command envelope");
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object") throw new Error("Expected a JSON object envelope");
  return Object.fromEntries(Object.entries(parsed));
};

const inheritedEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

const trustFixture = async (appRoot: string, env: Record<string, string>): Promise<void> => {
  const result = await run([process.execPath, sourceCli, "app:trust", "--format=json"], appRoot, env);
  expect(result.exitCode, result.stderr || result.stdout).toBe(0);
};

const makeEntryFixture = async (commandAliases: {
  readonly enabled?: boolean;
  readonly excludes?: ReadonlyArray<string>;
  readonly custom?: Readonly<Record<string, string>>;
}): Promise<{
  readonly appRoot: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}> => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "lando-command-alias-entry-"));
  const appRoot = join(fixtureRoot, "app");
  const cacheRoot = join(fixtureRoot, "cache");
  const env = {
    ...inheritedEnvironment(),
    LANDO_USER_CACHE_ROOT: cacheRoot,
    LANDO_USER_DATA_ROOT: join(fixtureRoot, "data"),
    LANDO_USER_CONF_ROOT: join(fixtureRoot, "conf"),
  };
  await mkdir(join(appRoot, ".lando", "scripts"), { recursive: true });
  await writeFile(join(appRoot, ".lando.yml"), "name: alias-entry\n");
  await writeFile(
    join(appRoot, ".lando", "scripts", "greet.bun.sh"),
    ["# ---", "# desc: Greet", "# ---", "echo -n entry-alias-ok", ""].join("\n"),
  );
  await Effect.runPromise(
    writeAppCommandCacheStrict({
      env,
      landofile: { name: "alias-entry", commandAliases },
      entries: [
        {
          id: "app:greet",
          summary: "Greet",
          _tag: "Ready",
          sourceKind: "bun-script",
          visibility: "public",
          input: emptyToolingInput(),
        },
      ],
      cwd: appRoot,
      cacheRoot,
    }),
  );
  return {
    appRoot,
    env,
    cleanup: () => rm(fixtureRoot, { recursive: true, force: true }),
  };
};

test("shipping entry root help lists active app aliases", async () => {
  const fixture = await makeEntryFixture({
    excludes: ["version"],
    custom: { hi: "app:greet" },
  });
  try {
    // Given / When
    const result = await run([process.execPath, sourceCli, "--help"], fixture.appRoot, fixture.env);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("THIS APP");
    expect(result.stdout).toContain("hi");
    expect(result.stdout).not.toContain("version -> meta:version");
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test("custom aliases preserve resolved canonical JSON identity in shipping and programmatic dispatch", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "lando-command-alias-scenario-"));
  const appRoot = join(fixtureRoot, "app");
  const cacheRoot = join(fixtureRoot, "cache");
  const env = {
    ...inheritedEnvironment(),
    PATH: "/no-such-path",
    LANDO_USER_CACHE_ROOT: cacheRoot,
    LANDO_USER_DATA_ROOT: join(fixtureRoot, "data"),
    LANDO_USER_CONF_ROOT: join(fixtureRoot, "conf"),
  };
  try {
    // Given
    await mkdir(join(appRoot, ".lando", "scripts"), { recursive: true });
    await writeFile(
      join(appRoot, ".lando.yml"),
      ["name: alias-scenario", "commandAliases:", "  custom:", "    version: app:greet", ""].join("\n"),
    );
    await writeFile(
      join(appRoot, ".lando", "scripts", "greet.bun.sh"),
      ["# ---", "# desc: Greet", "# ---", "echo -n alias-ok", ""].join("\n"),
    );
    await Effect.runPromise(
      writeAppCommandCacheStrict({
        env,
        landofile: { name: "alias-scenario", commandAliases: { custom: { version: "app:greet" } } },
        entries: [
          {
            id: "app:greet",
            summary: "Greet",
            _tag: "Ready",
            sourceKind: "bun-script",
            visibility: "public",
            input: emptyToolingInput(),
          },
        ],
        cwd: appRoot,
        cacheRoot,
      }),
    );
    const runner = join(fixtureRoot, "programmatic-dispatch-runner.ts");
    await writeFile(
      runner,
      [
        `import { runCli } from ${JSON.stringify(runCliPath)};`,
        "await runCli({ argv: Bun.argv.slice(2), rootUrl: new URL('./lando', import.meta.url).href });",
        "",
      ].join("\n"),
    );
    await trustFixture(appRoot, env);

    // When
    const [shipping, programmatic] = await Promise.all([
      run([process.execPath, sourceCli, "version", "--format=json"], appRoot, env),
      run([process.execPath, runner, "version", "--format=json"], appRoot, env),
    ]);

    // Then
    expect(shipping.exitCode).toBe(0);
    expect(programmatic.exitCode).toBe(0);
    expect(envelope(shipping.stdout)).toMatchObject({ command: "app:greet", ok: true });
    expect(envelope(programmatic.stdout)).toMatchObject({ command: "app:greet", ok: true });
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}, 30_000);

test("shipping entry aliases honor app custom remaps before fast paths", async () => {
  const fixture = await makeEntryFixture({
    custom: { version: "app:greet", shellenv: "app:greet", recipes: "app:greet" },
  });
  try {
    await trustFixture(fixture.appRoot, fixture.env);
    // Given / When
    const results = await Promise.all(
      ["version", "shellenv", "recipes"].map((token) =>
        run([process.execPath, sourceCli, token], fixture.appRoot, fixture.env),
      ),
    );

    // Then
    for (const result of results) {
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("entry-alias-ok");
    }
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test("shipping entry aliases honor app disablement before fast paths", async () => {
  const fixture = await makeEntryFixture({ excludes: ["version", "shellenv", "recipes"] });
  try {
    // Given / When
    const results = await Promise.all(
      ["version", "shellenv", "recipes"].map((token) =>
        run([process.execPath, sourceCli, token], fixture.appRoot, fixture.env),
      ),
    );

    // Then
    for (const result of results) {
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("UnknownCommandError");
    }
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test.each([
  {
    label: "custom remap",
    token: "scratch",
    id: "apps:scratch:start",
    policy: { custom: { scratch: "app:greet" } },
  },
  { label: "disablement", token: "scratch", id: "apps:scratch:start", policy: { excludes: ["scratch"] } },
  {
    label: "custom remap",
    token: "destroy",
    id: "app:destroy",
    policy: { custom: { destroy: "app:greet" } },
  },
  { label: "disablement", token: "destroy", id: "app:destroy", policy: { excludes: ["destroy"] } },
  { label: "enabled: false", token: "share:list", id: "app:share:list", policy: { enabled: false } },
])(
  "the $token alias ignores an app $label and still runs its built-in",
  async ({ token, id, policy }) => {
    const fixture = await makeEntryFixture(policy);
    try {
      // Given / When
      const [aliasResult, canonicalResult] = await Promise.all([
        run([process.execPath, sourceCli, token, "--help"], fixture.appRoot, fixture.env),
        run([process.execPath, sourceCli, id, "--help"], fixture.appRoot, fixture.env),
      ]);

      // Then
      expect(aliasResult.exitCode, aliasResult.stderr).toBe(0);
      expect(aliasResult.stdout).toContain(id);
      expect(aliasResult.stdout).not.toContain("app:greet");
      expect(canonicalResult.exitCode).toBe(0);
      expect(canonicalResult.stdout).toContain(id);
    } finally {
      await fixture.cleanup();
    }
  },
  30_000,
);

test("shipping entry classifies passthrough from the app alias target", async () => {
  const fixture = await makeEntryFixture({
    custom: { runtime: "meta:bun", execute: "meta:x" },
  });
  try {
    // Given / When
    const [bunResult, xResult, aliasRendererResult, canonicalRendererResult] = await Promise.all([
      run([process.execPath, sourceCli, "runtime", "--version"], fixture.appRoot, fixture.env),
      run([process.execPath, sourceCli, "execute", "--help"], fixture.appRoot, fixture.env),
      run(
        [process.execPath, sourceCli, "runtime", "--renderer=json", "--version"],
        fixture.appRoot,
        fixture.env,
      ),
      run(
        [process.execPath, sourceCli, "meta:bun", "--renderer=json", "--version"],
        fixture.appRoot,
        fixture.env,
      ),
    ]);

    // Then
    expect(bunResult.exitCode).toBe(0);
    expect(bunResult.stdout.trim()).toBe(Bun.version);
    expect(xResult.exitCode).toBe(0);
    expect(xResult.stdout).toContain("ALIASES");
    expect(xResult.stdout).toContain("meta:x");
    expect(aliasRendererResult.exitCode).toBe(canonicalRendererResult.exitCode);
    expect(aliasRendererResult.stderr).toBe(canonicalRendererResult.stderr);
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test("shipping entry parses universal flags after bun and x aliases are remapped", async () => {
  const fixture = await makeEntryFixture({
    custom: { bun: "app:greet", x: "app:greet" },
  });
  try {
    await trustFixture(fixture.appRoot, fixture.env);
    // Given / When
    const results = await Promise.all(
      ["bun", "x"].map((token) =>
        run([process.execPath, sourceCli, token, "--format=json"], fixture.appRoot, fixture.env),
      ),
    );

    // Then
    for (const result of results) {
      expect(result.exitCode).toBe(0);
      expect(envelope(result.stdout)).toMatchObject({ command: "app:greet", ok: true });
    }
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test("alias policy failures use the pre-command identity", async () => {
  const fixture = await makeEntryFixture({ custom: { broken: "app:missing" } });
  try {
    // Given / When
    const result = await run(
      [process.execPath, sourceCli, "broken", "--format=json"],
      fixture.appRoot,
      fixture.env,
    );

    // Then
    expect(result.exitCode).toBe(1);
    expect(envelope(result.stdout).command).toBe("cli:alias-resolution");
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

import { emptyToolingInput } from "../_support/tooling-input.ts";
