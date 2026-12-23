import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
let root = "";
let app = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-tooling-consent-"));
  app = join(root, "app");
  await mkdir(join(app, ".lando/scripts"), { recursive: true });
  await writeFile(
    join(app, ".lando.yml"),
    [
      "name: tooling-consent",
      "tooling:",
      "  reset-db:",
      '    service: ":host"',
      "    description: Reset the database",
      "    vars:",
      "      WHEN:",
      "        sh: touch vars-ran && echo now",
      '    cmd: echo "reset {{ vars.WHEN }}"',
      "    destructive: true",
      "  seed:",
      '    service: ":host"',
      "    cmd: echo seed",
      "events:",
      "  pre-reset-db:",
      '    - cmd: "touch event-ran"',
      '      service: ":host"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(app, ".lando/scripts/wipe.bun.sh"),
    "# ---\n# desc: Wipe uploads\n# destructive: true\n# ---\ntouch script-ran\necho wiped $1\n",
  );
});
afterAll(() => rm(root, { recursive: true, force: true }));

const lando = (...argv: readonly string[]) => landoIn(app, ...argv);
const landoIn = async (cwd: string, ...argv: readonly string[]) => {
  const child = Bun.spawn([process.execPath, cli, "--trust-project", ...argv], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
    },
  });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, body: JSON.parse(stdout) };
};

test("a destructive task does nothing at all when nobody can answer", async () => {
  for (const argv of [
    ["reset-db", "--format=json"],
    ["reset-db", "--yes=false", "--format=json"],
    ["reset-db", "--format=json", "--", "--yes"],
    ["wipe", "--format=json"],
  ]) {
    const { exitCode, body } = await lando(...argv);
    expect(exitCode).toBe(1);
    expect(body).toMatchObject({
      ok: false,
      error: {
        _tag: "CommandConfirmationError",
        reason: "non-interactive",
        commandId: `app:${argv[0]}`,
        flag: "yes",
      },
    });
  }
  for (const marker of ["vars-ran", "event-ran", "script-ran"])
    expect(existsSync(join(app, marker))).toBe(false);
}, 60_000);

test("--yes approves a destructive run and is not passed to it", async () => {
  expect((await lando("reset-db", "-y", "--format=json", "--", "--yes", "one")).body).toMatchObject({
    ok: true,
    result: { exitCode: 0, stdout: "reset now --yes one\n" },
  });
  expect((await lando("wipe", "--yes", "one", "--format=json")).body).toMatchObject({
    ok: true,
    result: { exitCode: 0, stdout: "wiped one\n" },
  });
}, 60_000);

test("a task that is not destructive still receives --yes and -y", async () => {
  expect((await lando("seed", "--yes", "-y", "--format=json")).body).toMatchObject({
    result: { stdout: "seed --yes -y\n" },
  });
}, 60_000);

test("a --yes that is neither true nor false is refused", async () => {
  expect((await lando("reset-db", "--yes=maybe", "--format=json")).body).toMatchObject({
    ok: false,
    error: { _tag: "ToolingInputError", field: "yes" },
  });
}, 60_000);

test("--yes on a task that declares its own yes explains the conflict, and works once it is fixed", async () => {
  const broken = join(root, "broken");
  await mkdir(broken, { recursive: true });
  const task = [
    "name: tooling-consent-broken",
    "tooling:",
    "  wipe-db:",
    '    service: ":host"',
    "    cmd: echo wiped",
    "    destructive: true",
    "",
  ].join("\n");
  await writeFile(
    join(broken, ".lando.yml"),
    `${task}    flags:\n      yes:\n        description: Mine\n        boolean: true\n`,
  );
  const { body } = await landoIn(broken, "wipe-db", "--yes", "--format=json");
  expect(body.error._tag).toBe("ToolingCompileError");
  expect(body.error.message).toEndWith("so the task cannot declare its own.");
  expect(body.error.message).not.toContain("[redacted]");
  await writeFile(join(broken, ".lando.yml"), task);
  expect((await landoIn(broken, "wipe-db", "--yes", "--format=json")).body).toMatchObject({
    ok: true,
    result: { stdout: "wiped\n" },
  });
}, 60_000);

test("help says how the task gets consent", async () => {
  expect((await lando("reset-db", "--help", "--format=json")).body.result.target).toMatchObject({
    destructive: true,
    confirmation: { asks: "always", flag: "yes" },
  });
  expect((await lando("seed", "--help", "--format=json")).body.result.target.destructive).toBe(false);
}, 60_000);
