import { describe, expect, test } from "bun:test";
import {
  type ProviderAcceptanceCellId,
  buildProviderAcceptancePlan,
} from "../../../scripts/provider-matrix-plan.ts";
import {
  evaluateProviderAcceptanceReport,
  preflightProviderAcceptanceCell,
  runProviderAcceptanceCell,
} from "../../../scripts/provider-matrix-report.ts";

const machineCellIds = [
  "lando-machine-macos",
  "lando-machine-windows",
  "podman-machine-macos",
  "podman-machine-windows",
] as const;

describe("provider machine lifecycle acceptance", () => {
  test("declares advisory managed and system lifecycle cells for macOS and Windows", () => {
    const cells = machineCellIds.map(buildProviderAcceptancePlan);

    expect(cells.map((cell) => cell.runsOn)).toEqual([undefined, "windows-2025", undefined, "windows-2025"]);
    expect(cells.map((cell) => cell.platform)).toEqual(["darwin", "win32", "darwin", "win32"]);
    expect(cells.map((cell) => cell.provider)).toEqual(["lando", "lando", "podman", "podman"]);
    expect(cells.every((cell) => !cell.releaseBlocking)).toBe(true);
    expect(cells.every((cell) => cell.checks.map((check) => check.id).includes("machine-lifecycle"))).toBe(
      true,
    );
  });

  test("runs the Compose knob transport proof in the managed Windows cell", () => {
    // Given
    const cell = buildProviderAcceptancePlan("lando-machine-windows");

    // When
    const check = cell.checks.find((candidate) => candidate.id === "compose-knobs-transport");

    // Then
    expect(check?.command).toEqual([
      "bun",
      "test",
      "./container-runtime/test/compose-knobs-transport.test.ts",
    ]);
  });

  test("requires an exact lifecycle opt-in before running a native host cell", () => {
    const cell = buildProviderAcceptancePlan("lando-machine-macos");
    const input = {
      cell,
      platform: "darwin" as const,
      isSocket: () => false,
      isCommand: () => true,
    };

    const absent = preflightProviderAcceptanceCell({ ...input, env: {} });
    const malformed = preflightProviderAcceptanceCell({
      ...input,
      env: { LANDO_TEST_PROVIDER_LANDO_MACHINE_LIFECYCLE: "yes" },
    });
    const enabled = preflightProviderAcceptanceCell({
      ...input,
      env: { LANDO_TEST_PROVIDER_LANDO_MACHINE_LIFECYCLE: "1" },
    });

    expect(absent).toEqual({
      available: false,
      reason: "LANDO_TEST_PROVIDER_LANDO_MACHINE_LIFECYCLE=1 is required.",
    });
    expect(malformed).toEqual(absent);
    expect(enabled).toEqual({ available: true });
  });

  test("structured-skips an opted-in cell when machine tooling is absent", () => {
    const unavailable = preflightProviderAcceptanceCell({
      cell: buildProviderAcceptancePlan("podman-machine-windows"),
      env: { LANDO_TEST_PROVIDER_PODMAN_MACHINE_LIFECYCLE: "1" },
      platform: "win32",
      isSocket: () => false,
      isCommand: () => false,
    });

    expect(unavailable).toEqual({
      available: false,
      reason: "Podman machine command was not found.",
    });
  });

  test("records a successful native lifecycle check as passed", async () => {
    const report = await runProviderAcceptanceCell({
      cell: buildProviderAcceptancePlan("lando-machine-macos"),
      prerequisites: { available: true },
      runCommand: () => Promise.resolve({ exitCode: 0, stdout: "lifecycle complete", stderr: " 1 pass\n" }),
    });

    expect(report).toMatchObject({
      cellId: "lando-machine-macos",
      releaseBlocking: false,
      outcome: "passed",
      checks: [{ id: "machine-lifecycle", outcome: "passed", evidence: { exitCode: 0 } }],
    });
    expect(report.skip).toBeUndefined();
  });

  test("records a claimed lifecycle command failure instead of passing or skipping it", async () => {
    const report = await runProviderAcceptanceCell({
      cell: buildProviderAcceptancePlan("podman-machine-windows"),
      prerequisites: { available: true },
      runCommand: (command) =>
        Promise.resolve({ exitCode: 9, stdout: "partial lifecycle", stderr: command.join(" ") }),
    });

    expect(report).toMatchObject({
      cellId: "podman-machine-windows",
      releaseBlocking: false,
      outcome: "failed",
      checks: [{ id: "machine-lifecycle", outcome: "failed", evidence: { exitCode: 9 } }],
    });
    expect(report.skip).toBeUndefined();
    expect(evaluateProviderAcceptanceReport(report)).toEqual({
      exitCode: 1,
      reason: "advisory cell failed",
    });
  });

  test("preserves the release-blocking Linux provider cells", () => {
    const linuxCellIds: readonly ProviderAcceptanceCellId[] = [
      "docker-engine-linux",
      "lando-podman6-linux",
      "podman-podman6-linux",
    ];
    const linuxCells = linuxCellIds.map(buildProviderAcceptancePlan);

    expect(linuxCells.every((cell) => cell.releaseBlocking)).toBe(true);
    expect(linuxCells.every((cell) => cell.runsOn === "ubuntu-26.04")).toBe(true);
  });
});
