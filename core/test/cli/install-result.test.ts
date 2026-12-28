import { expect, test } from "bun:test";
import { delimiter, join, resolve } from "node:path";
import { installResult, renderInstallResult } from "../../src/cli/commands/install-result";

const cwd = process.cwd();
const binary = process.platform === "win32" ? "lando.exe" : "lando";
const path = resolve(cwd, "installed", binary);
const version = "4.0.2";
const onPath = `other${delimiter}installed${process.platform === "win32" ? "\\" : "/"}`;

test.each([
  { change: { status: "installed" }, searchPath: onPath, setup: true, activate: false },
  { change: { status: "installed" }, searchPath: "installed-other", setup: true, activate: true },
  { change: { status: "updated", fromVersion: "4.0.1" }, searchPath: "other", setup: false, activate: true },
  { change: { status: "unchanged" }, searchPath: onPath, setup: false, activate: false },
] as const)("advises only needed steps for $change.status with PATH=$searchPath", (scenario) => {
  const { change, searchPath, setup, activate } = scenario;
  const receipt = installResult({ path, version, ...change }, { cwd, env: { PATH: searchPath } });

  expect(receipt.nextCommands).toHaveLength(Number(setup) + Number(activate));
  expect(receipt.nextCommands.includes("lando setup")).toBe(setup);
  if (activate) expect(receipt.nextCommands[0]).toContain(join("installed", binary));
});

test("shows both releases and the destination of an update, without an empty next-steps section", () => {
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
