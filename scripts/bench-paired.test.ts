import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { commandArgv } from "./bench-paired.ts";
import { judge, summarizePairs } from "./bench-paired-stats.ts";

test("uses within-pair differences even when the baseline varies between pairs", () => {
  const stats = summarizePairs([
    { base: 20, candidate: 23 },
    { base: 10, candidate: 11 },
  ]);
  expect(stats.base).toEqual({ meanMs: 15, medianMs: 15, minMs: 10 });
  expect(stats.candidate).toEqual({ meanMs: 17, medianMs: 17, minMs: 11 });
  // Differences 3 and 1 have mean 2 and standard error 1; t(1, .975) = 12.7062.
  expect(stats.deltaMs).toBe(2);
  expect(stats.ci95Ms[0]).toBeCloseTo(-10.7062, 2);
  expect(stats.ci95Ms[1]).toBeCloseTo(14.7062, 2);
});

test("reports zero uncertainty for a constant delta despite an outlier in both commands", () => {
  const stats = summarizePairs([
    { base: 100, candidate: 99 },
    { base: 8, candidate: 7 },
    { base: 9, candidate: 8 },
  ]);
  expect(stats.base).toEqual({ meanMs: 39, medianMs: 9, minMs: 8 });
  expect(stats.ci95Ms).toEqual([-1, -1]);
});

test.each([
  { ab: [-1, 4], aa: [-2, 2], verdict: "pass" },
  { ab: [5, 6], aa: undefined, verdict: "fail" },
  { ab: [4, 6], aa: undefined, verdict: "inconclusive" },
  { ab: [5, 6], aa: [-3, 0], verdict: "inconclusive" },
  { ab: [0, 1], aa: [2, 3], verdict: "inconclusive" },
] as const)("judges $ab against 4 ms with control $aa: $verdict", ({ ab, aa, verdict }) => {
  expect(judge(ab, 4, aa)).toBe(verdict);
});

test("bench:paired runs both commands and the optional control in fresh processes", () => {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "run",
      "bench:paired",
      "--base",
      JSON.stringify(["bun", "-e", "0"]),
      "--candidate",
      JSON.stringify([process.execPath, "-e", "0"]),
      "--control",
      "--budget-ms",
      "1e100",
      "--pairs",
      "3",
      "--warmups",
      "0",
      "--json",
    ],
    cwd: resolve(import.meta.dir, ".."),
  });
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({
    verdict: "pass",
    comparison: { pairs: 3 },
    control: { pairs: 3 },
  });
});

test("commands are JSON argv arrays, never shell strings", () => {
  expect(commandArgv('["C:/Program Files/x.exe","shellenv"]', "--base")).toEqual([
    "C:/Program Files/x.exe",
    "shellenv",
  ]);
  for (const raw of ["bun -e 0", "[]", '[1,"x"]', undefined]) {
    expect(() => commandArgv(raw, "--base")).toThrow("--base requires a JSON string array");
  }
});

test.skipIf(process.platform === "win32").each([
  { name: "a long command", command: ["sleep", "30"] },
  { name: "back-to-back short commands", command: ["true"] },
])(
  "interrupting $name removes the Lando roots, reports nothing, and exits by the signal",
  async ({ command }) => {
    const temp = mkdtempSync(join(tmpdir(), "bench-paired-signal-"));
    try {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          "scripts/bench-paired.ts",
          "--base",
          JSON.stringify(command),
          "--candidate",
          JSON.stringify(command),
          "--budget-ms",
          "1",
          "--pairs",
          "1000000",
          "--warmups",
          "0",
        ],
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, TMPDIR: temp },
        stdout: "ignore",
        stderr: "pipe",
      });
      const deadline = Date.now() + 10_000;
      while (!readdirSync(temp).some((name) => name.startsWith("lando-bench-paired-"))) {
        if (Date.now() > deadline) throw new Error("bench:paired never created its roots");
        await Bun.sleep(20);
      }
      await Bun.sleep(200);
      child.kill("SIGINT");
      const stderr = await new Response(child.stderr).text();
      await child.exited;
      expect(child.signalCode).toBe("SIGINT");
      expect(stderr).toBe("");
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  },
  20_000,
);
