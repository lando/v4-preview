import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { gzipSync } from "node:zlib";

assert(process.platform === "linux" && process.arch === "x64", "Linux x64 required");
const args = Bun.argv.slice(2);
const unified = args[1];
assert(
  args.length === 0 || (args.length === 2 && args[0] === "--unified" && unified && isAbsolute(unified)),
  "Usage: bun plugin/bench.ts [--unified /absolute/path/to/lando-blood]",
);
const samples = 50;
const warmups = 3;
const root = import.meta.dir;
const temp = mkdtempSync("/tmp/blood-greeting-");

function stats(data: number[]) {
  const sorted = [...data].sort((a, b) => a - b);
  const rank = (q: number) => sorted[Math.ceil(data.length * q) - 1];
  return { p50: rank(0.5), p95: rank(0.95), data };
}

// Mirror the six-layer success case from validate/compare.ts without launching the SDK.
function validation(file: string) {
  const layers = {
    ".lando.base.yml": "name: base\nservices:\n  web:\n    type: nginx\n    port: 80\n",
    ".lando.dist.yml": "name: dist\nservices:\n  db:\n    type: mysql\n",
    ".lando.upstream.yml": "name: upstream\nservices:\n  web:\n    type: apache\n",
    ".lando.yml": "name: app\nservices:\n  web:\n    port: 8080\n",
    ".lando.local.yml": "name: local\nservices:\n  web:\n    port: 9090\n",
    ".lando.user.yml": "name: personal\n",
  };
  for (const [name, text] of Object.entries(layers)) writeFileSync(`${temp}/${name}`, text);
  const expected = [
    "OK layers=6 services=2",
    "name .lando.user.yml:1:1",
    "services.db.type .lando.dist.yml:4:5",
    "services.web.port .lando.local.yml:4:5",
    "services.web.type .lando.upstream.yml:4:5",
  ];
  return target(file, ["validate", temp], (output) =>
    assert.deepEqual(output.trim().split("\n").sort(), expected),
  );
}

function greeting(file: string) {
  return target(file, ["demo:greet", "Ada"], (output) =>
    assert.equal(output, '{"api":1,"message":"Hello, Ada!"}\n', file),
  );
}

function target(file: string, argv: string[], verify: (output: string) => void) {
  let first: { ms: number; peakKiB: number | null } | undefined;
  const ms: number[] = [];
  const rss: number[] = [];
  return {
    run(record: boolean) {
      const child = Bun.spawnSync([`${temp}/measure`, `${temp}/sample`, file, ...argv], {
        cwd: temp,
        env: { HOME: temp, LANG: "C" },
        stdin: "ignore",
        timeout: 25000,
      });
      assert.equal(child.exitCode, 0, `${file}: ${child.stderr}`);
      assert.equal(child.stderr.length, 0, file);
      verify(child.stdout.toString());
      const [ns, kib] = readFileSync(`${temp}/sample`, "utf8").trim().split(" ").map(Number);
      assert(ns !== undefined && kib !== undefined && ns > 0 && kib >= 0);
      first ??= { ms: ns / 1e6, peakKiB: kib || null };
      if (!record) return;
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
        first,
        ms: stats(ms),
        peakKiB: rss.includes(0) ? null : stats(rss),
      };
    },
  };
}

try {
  for (const cmd of [
    ...(unified ? [] : [["./build.sh"]]),
    ["cc", "-O2", "../bench/measure.c", "-o", `${temp}/measure`],
    [process.execPath, "build", "--compile", "./bun-host.js", "--outfile", `${temp}/bun-host`],
  ]) {
    const build = Bun.spawnSync(cmd, { cwd: root });
    assert.equal(build.exitCode, 0, build.stdout.toString() + build.stderr.toString());
  }
  const native = greeting(unified ?? `${root}/.build/plugin`);
  const bun = greeting(`${temp}/bun-host`);
  for (const host of [native, bun]) host.run(false);
  for (let i = -warmups; i < samples; i++) {
    for (const host of i % 2 ? [bun, native] : [native, bun]) host.run(i >= 0);
  }
  const validate = unified ? validation(unified) : undefined;
  if (validate) {
    validate.run(false);
    for (let i = -warmups; i < samples; i++) validate.run(i >= 0);
  }
  console.log(
    JSON.stringify({
      bunVersion: Bun.version,
      samples,
      warmups,
      native: native.report(),
      bun: bun.report(),
      validate: validate?.report(),
    }),
  );
} finally {
  rmSync(temp, { recursive: true });
}
