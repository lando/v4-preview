import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";

assert(process.platform === "linux" && process.arch === "x64", "Linux x64 required");
const samples = 50;
const root = import.meta.dir;
const temp = mkdtempSync("/tmp/blood-greeting-");

function stats(data: number[]) {
  const sorted = [...data].sort((a, b) => a - b);
  const rank = (q: number) => sorted[Math.ceil(data.length * q) - 1];
  return { p50: rank(0.5), p95: rank(0.95), data };
}

function target(file: string) {
  const ms: number[] = [];
  const rss: number[] = [];
  return {
    run(record: boolean) {
      const child = Bun.spawnSync([`${temp}/measure`, `${temp}/sample`, file, "demo:greet", "Ada"], {
        cwd: temp,
        env: { HOME: temp, LANG: "C" },
        stdin: "ignore",
        timeout: 25000,
      });
      assert.equal(child.exitCode, 0, `${file}: ${child.stderr}`);
      assert.equal(child.stderr.length, 0, file);
      assert.equal(child.stdout.toString(), '{"api":1,"message":"Hello, Ada!"}\n', file);
      if (!record) return;
      const [ns, kib] = readFileSync(`${temp}/sample`, "utf8").trim().split(" ").map(Number);
      assert(ns !== undefined && kib !== undefined && ns > 0 && kib >= 0);
      ms.push(ns / 1e6);
      rss.push(kib);
    },
    report() {
      const bytes = readFileSync(file);
      assert.equal(bytes.readUInt32BE(), 0x7f454c46, "expected compiled ELF");
      return {
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        gzip9: gzipSync(bytes, { level: 9 }).length,
        ms: stats(ms),
        peakKiB: rss.includes(0) ? null : stats(rss),
      };
    },
  };
}

try {
  for (const cmd of [
    ["./build.sh"],
    ["cc", "-O2", "../bench/measure.c", "-o", `${temp}/measure`],
    [process.execPath, "build", "--compile", "./bun-host.js", "--outfile", `${temp}/bun-host`],
  ]) {
    const build = Bun.spawnSync(cmd, { cwd: root });
    assert.equal(build.exitCode, 0, build.stdout.toString() + build.stderr.toString());
  }
  const native = target(`${root}/.build/plugin`);
  const bun = target(`${temp}/bun-host`);
  for (let i = -3; i < samples; i++) {
    for (const host of i % 2 ? [bun, native] : [native, bun]) host.run(i >= 0);
  }
  console.log(
    JSON.stringify({ bunVersion: Bun.version, samples, native: native.report(), bun: bun.report() }),
  );
} finally {
  rmSync(temp, { recursive: true });
}
