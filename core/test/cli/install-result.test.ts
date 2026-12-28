import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installResult, renderInstallResult } from "../../src/cli/commands/install-result";

const binary = process.platform === "win32" ? "lando.exe" : "lando";
const version = "4.0.2";
const onPath = `installed${delimiter}other`;
const shadowed = `other${delimiter}installed`;

const installFixture = async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-install-result-"));
  const path = join(cwd, "installed", binary);
  try {
    for (const dir of ["installed", "other"]) {
      await mkdir(join(cwd, dir));
      await writeFile(join(cwd, dir, binary), "", { mode: 0o755 });
    }
    return { cwd, path, [Symbol.asyncDispose]: () => rm(cwd, { recursive: true, force: true }) };
  } catch (cause) {
    await rm(cwd, { recursive: true, force: true });
    throw cause;
  }
};

test.each([
  { change: { status: "installed" }, searchPath: onPath, setup: true, activate: false },
  { change: { status: "installed" }, searchPath: shadowed, setup: true, activate: true },
  { change: { status: "installed" }, searchPath: "installed-other", setup: true, activate: true },
  { change: { status: "updated", fromVersion: "4.0.1" }, searchPath: "other", setup: false, activate: true },
  { change: { status: "unchanged" }, searchPath: onPath, setup: false, activate: false },
] as const)("advises only needed steps for $change.status with PATH=$searchPath", async (scenario) => {
  await using fixture = await installFixture();
  const { cwd, path } = fixture;
  const { change, searchPath, setup, activate } = scenario;
  const receipt = installResult({ path, version, ...change }, { cwd, env: { PATH: searchPath } });

  expect(receipt.nextCommands).toHaveLength(Number(setup) + Number(activate));
  expect(receipt.nextCommands.includes("lando setup")).toBe(setup);
  if (activate) expect(receipt.nextCommands[0]).toContain(join("installed", binary));
});

test("does not offer activation when PATH resolves to a symlink to the installed binary", async () => {
  await using fixture = await installFixture();
  const { cwd, path } = fixture;
  await symlink(join(cwd, "installed"), join(cwd, "alias"), "junction");
  const receipt = installResult({ path, version, status: "unchanged" }, { cwd, env: { PATH: "alias" } });
  expect(receipt.nextCommands).toEqual([]);
});

test("shows both releases and the destination of an update, without an empty next-steps section", async () => {
  await using fixture = await installFixture();
  const { cwd, path } = fixture;
  const receipt = installResult(
    { path, version, status: "updated", fromVersion: "4.0.1" },
    { cwd, env: { PATH: onPath } },
  );

  expect(receipt).toMatchObject({ fromVersion: "4.0.1", version });
  const output = renderInstallResult(receipt);
  expect(output).toStartWith("Updated Lando from 4.0.1 to 4.0.2");
  expect(output).toContain(path);
  expect(output).not.toContain("\n\n");
});
