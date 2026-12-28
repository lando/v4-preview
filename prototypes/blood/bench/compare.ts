#!/usr/bin/env bun
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const releaseDigest = "25fd2622fa02f7595fbefbd1869c99dfe54df7ba8795ad2253ba3f5f74219c44";
const path = "services.web.environment";
const tab = ["__internal:complete", "1", "bash", "1", "lando"];
const task = [...tab, "gree"];
const empty = "lando-completion 1 none\n";
const cases = {
  missing: { argv: task, expected: empty },
  fresh: { argv: task, expected: `${empty}greet\tSay hi.\n` },
  stale: { argv: task, expected: empty },
  completion: {
    argv: [...tab, "star"],
    expected: "lando-completion 1 none\nstart\tStart the current Lando app.\n",
  },
  discovery: {
    argv: [...tab, "local:ins"],
    expected: "lando-completion 1 none\nlocal:inspect\tInspect local fixture.\n",
  },
  config: {
    argv: ["app:config", "--source", "merged", "--path", path, "--format=json"],
    expected: { source: "merged", path, value: { KEEP: "base", MODE: "local", ADD: "extra" } },
  },
  plugin: { argv: ["local:inspect", "--format=json"], expected: "fixture-ok" },
};
type Case = keyof typeof cases;
function fixture(root: string, name: Case) {
  const app = `${root}/app`;
  const cwd = `${app}/nested`;
  mkdirSync(cwd, { recursive: true });
  mkdirSync(`${root}/home`);
  const env = {
    HOME: `${root}/home`,
    PATH: "/usr/bin:/bin",
    TMPDIR: root,
    NO_COLOR: "1",
    LANG: "C.UTF-8",
    LANDO_USER_CONF_ROOT: `${root}/conf`,
    LANDO_USER_DATA_ROOT: `${root}/data`,
    LANDO_USER_CACHE_ROOT: `${root}/cache`,
    LANDO_SYSTEM_PLUGIN_ROOT: `${root}/system`,
    LANDO_CONFIG__TELEMETRY__ENABLED: "0",
  };
  writeFileSync(
    `${app}/.lando.yml`,
    "name: bench\nservices:\n  web:\n    type: node:22\n    environment:\n      KEEP: base\n      MODE: base\n",
  );
  writeFileSync(
    `${app}/.lando.local.yml`,
    "services:\n  web:\n    environment:\n      MODE: local\n      ADD: extra\n",
  );
  if (name === "discovery" || name === "plugin") {
    const dir = `${app}/.lando/plugins`;
    const plugin = `${dir}/fixture`;
    mkdirSync(plugin, { recursive: true });
    const identity = { name: "@example/local-help", version: "1.0.0" };
    const command = { id: "local:inspect", summary: "Inspect local fixture." };
    writeFileSync(`${dir}/registry.json`, JSON.stringify({ [identity.name]: { ...identity, path: plugin } }));
    writeFileSync(
      `${plugin}/package.json`,
      JSON.stringify({
        landoPlugin: {
          ...identity,
          api: 4,
          entry: "index.ts",
          description: "Local fixture commands.",
          contributes: { commands: [command] },
        },
      }),
    );
    writeFileSync(
      `${plugin}/index.ts`,
      name === "discovery"
        ? 'import {writeFileSync} from "node:fs"; writeFileSync("loaded","1"); throw Error("unexpected plugin execution")'
        : `
import { Effect, Schema } from "effect";
export const commands = new Map([["local:inspect", async () => ({
  ...${JSON.stringify(command)}, namespace:"local", bootstrap:"plugins",
  resultSchema:Schema.String, run: () => Effect.succeed("fixture-ok")
})]]);`,
    );
  }
  if (name === "missing" || name === "fresh" || name === "stale") {
    writeFileSync(
      `${app}/.lando.yml`,
      "name: bench\ntooling:\n  greet:\n    service: :host\n    description: Say hi.\n    cmd: echo hi\n",
    );
    rmSync(`${app}/.lando.local.yml`);
  }
  return { env, cwd, root, app };
}

type Fixture = ReturnType<typeof fixture>;
function files(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .flatMap((name) => {
      const file = resolve(root, name);
      const st = lstatSync(file, { bigint: true });
      if (st.isDirectory()) return [];
      assert(st.isFile(), "unexpected non-regular file");
      return [
        {
          name,
          bytes: Number(st.size),
          mtime: st.mtimeNs,
          inode: st.ino,
          hash: Bun.hash(readFileSync(file)),
        },
      ];
    });
}

function prepare(options: Fixture, name: Case, file: string) {
  if (name === "fresh" || name === "stale") {
    const refresh = Bun.spawnSync([file, "app:cache:refresh"], { ...options, timeout: 25000 });
    assert.equal(
      refresh.exitCode,
      0,
      `index refresh failed for ${name}: ${refresh.stderr.toString().slice(0, 300)}`,
    );
    assert(
      files(options.root).some((f) => !f.name.startsWith("app/")),
      "no index produced",
    );
    if (name === "stale") {
      const before = files(options.root);
      const probe = Bun.spawnSync([file, ...task], { ...options, timeout: 25000 });
      assert.equal(probe.exitCode, 0);
      assert.equal(probe.stderr.length, 0);
      assert.equal(probe.stdout.toString(), cases.fresh.expected, "stale setup needs a working fresh index");
      assert.deepEqual(files(options.root), before, "fresh probe modified files");
      const input = `${options.app}/.lando.yml`;
      writeFileSync(input, readFileSync(input, "utf8").replace("greet:", "different:"));
    }
  }
}

// Probe compatibility against the very same bytes, paths and timestamps.
function crossCheck(temp: string, base: string, native: string) {
  const options = fixture(`${temp}/cross`, "fresh");
  prepare(options, "fresh", base);
  const check = (bin: string) => {
    const before = files(options.root);
    const r = Bun.spawnSync([bin, ...task], { ...options, timeout: 25000 });
    assert.deepEqual(files(options.root), before, "Bun cache or fixture modified");
    assert.equal(r.exitCode, 0);
    assert.equal(r.stderr.length, 0);
    return r.stdout.toString();
  };
  assert.equal(check(base), cases.fresh.expected);
  const response = check(native);
  assert(response === cases.fresh.expected || response === empty, "invalid foreign index reply");
  const input = `${options.app}/.lando.yml`;
  writeFileSync(input, readFileSync(input, "utf8").replace("greet:", "different:"));
  assert.equal(check(base), empty);
  assert.equal(check(native), empty, "stale Bun index accepted");
  return response === empty ? "ignored (no compatibility credit)" : "fresh reply matched, stale suppressed";
}

function artifact(file: string, elf = true) {
  const bytes = readFileSync(file);
  if (elf) assert.equal(bytes.readUInt32BE(), 0x7f454c46, "compiled ELF required");
  return {
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    gzip9: gzipSync(bytes, { level: 9 }).length,
  };
}

function stats(data: number[]) {
  const sorted = [...data].sort((a, b) => a - b);
  const rank = (q: number) => sorted[Math.ceil(data.length * q) - 1];
  return { p50: rank(0.5), p95: rank(0.95), data };
}

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    payload: { type: "string", multiple: true },
    optional: { type: "string", multiple: true },
    "source-sha256": { type: "string" },
    samples: { type: "string", default: "50" },
    case: { type: "string", multiple: true },
  },
});
assert(
  process.platform === "linux" && process.arch === "x64" && values.baseline,
  "Usage: bun compare.ts --baseline ELF [--candidate ELF] [--case completion|missing|fresh|stale|discovery|config|plugin] [--samples 50] [--source-sha256 SHA256]",
);
const samples = Number(values.samples);
assert(Number.isSafeInteger(samples) && samples > 0, "--samples must be a positive integer");
const selected = values.case ?? Object.keys(cases);
assert(
  selected.every((k) => Object.hasOwn(cases, k)) && new Set(selected).size === selected.length,
  "Unknown or repeated case",
);
const targets = [values.baseline, ...(values.candidate ? [values.candidate] : [])].map((file, i) => ({
  id: i ? "candidate" : "baseline",
  file: resolve(file),
  ...artifact(file),
}));
assert(targets[0]);
assert.equal(targets[0].sha256, values["source-sha256"] ?? releaseDigest, "baseline digest mismatch");
assert(targets[0].sha256 !== targets[1]?.sha256, "identical binaries");
const payload = (values.payload ?? []).map((f) => artifact(f, false));
const optional = (values.optional ?? []).map((f) => artifact(f, false));
assert(values.candidate || !(payload.length + optional.length), "detached files require a candidate");
const temp = mkdtempSync("/tmp/blood-bench-");
try {
  const helper = `${temp}/measure`;
  const build = Bun.spawnSync([
    "cc",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    `${import.meta.dir}/measure.c`,
    "-o",
    helper,
  ]);
  assert.equal(build.exitCode, 0, build.stderr.toString());
  const version = Bun.spawnSync([targets[0].file, "--version"], {
    ...fixture(`${temp}/version`, "completion"),
    timeout: 25000,
  });
  assert.equal(version.exitCode, 0);
  assert.equal(
    version.stdout.toString().trim(),
    values["source-sha256"] ? "4.0.0-dev+c16b33879" : "4.0.0-dev+4b659a8",
  );
  const cross =
    targets[1] && selected.includes("fresh") ? crossCheck(temp, targets[0].file, targets[1].file) : undefined;
  const tests = (selected as Case[]).map((name) => {
    const { argv, expected } = cases[name];
    const runs = targets.map(({ id, file }) => {
      const options = fixture(`${temp}/${name}-${id}`, name);
      prepare(options, name, file);
      const initial = files(options.root);
      let createdBytes = 0;
      let firstMs = 0;
      const elapsed: number[] = [];
      const rss: number[] = [];
      function run(record: boolean, first = false) {
        const child = Bun.spawnSync([helper, `${temp}/sample`, file, ...argv], {
          ...options,
          stdin: "ignore",
          timeout: 25000,
        });
        const label = `${id} ${name}`;
        assert.equal(
          child.exitCode,
          0,
          `${label} failed (exit ${child.exitCode}): ${child.stderr.toString().slice(0, 300)}`,
        );
        assert.equal(child.stderr.length, 0, `${label} unexpected stderr`);
        const out = child.stdout.toString();
        if (argv[0] === tab[0]) {
          assert.equal(out, expected, label);
          assert.deepEqual(files(options.root), initial, `${label} modified index or fixture`);
        } else {
          const body = JSON.parse(out);
          assert.deepEqual(
            body,
            {
              apiVersion: "v4",
              command: argv[0],
              ok: true,
              result: expected,
              warnings: [],
              deprecations: [],
            },
            label,
          );
        }
        if (argv[0] !== tab[0]) {
          const after = files(options.root);
          assert.deepEqual(
            after.filter((f) => f.name.startsWith("app/")),
            initial.filter((f) => f.name.startsWith("app/")),
            "app changed",
          );
          if (first)
            createdBytes = after
              .filter((f) => !initial.some((old) => old.name === f.name))
              .reduce((n, f) => n + f.bytes, 0);
        }
        if (record || first) {
          const [ns, kib] = readFileSync(`${temp}/sample`, "utf8").trim().split(" ").map(Number);
          assert(ns !== undefined && kib !== undefined && ns > 0 && kib >= 0);
          if (first) {
            firstMs = ns / 1e6;
            return;
          }
          elapsed.push(ns / 1e6);
          rss.push(kib);
        }
      }
      return {
        id,
        run,
        report: () => ({
          id,
          createdBytes,
          firstMs,
          firstInvocation: name === "fresh" || name === "stale" ? "after index setup" : "empty Lando roots",
          ms: stats(elapsed),
          peakKiB: rss.includes(0) ? null : stats(rss),
        }),
      };
    });
    return { name, argv, runs };
  });
  // Gate the entire selection before collecting any timed samples.
  for (const test of tests) for (const target of test.runs) target.run(false, true);
  for (const { runs } of tests) {
    for (let i = -3; i < samples; i++) {
      for (const target of i % 2 ? [...runs].reverse() : runs) target.run(i >= 0);
    }
  }
  console.log(
    JSON.stringify(
      {
        platform: "linux-x64",
        kernel: release(),
        cpu: cpus()[0]?.model,
        bun: Bun.version,
        samples,
        warmups: 3,
        baseline: values["source-sha256"]
          ? "c16b33879e8ca98fe96f3db559b0d62e00a046ca (local build)"
          : "v4.0.0-dev.2212",
        cross,
        targets: targets.map(({ file, ...rest }) => ({
          ...rest,
          ...(rest.id === "candidate"
            ? {
                payload,
                optional,
                requiredBytes: rest.bytes + payload.reduce((n, f) => n + f.bytes, 0),
                requiredGzip9: rest.gzip9 + payload.reduce((n, f) => n + f.gzip9, 0),
              }
            : {}),
        })),
        tests: tests.map(({ name, argv, runs }) => ({ name, argv, results: runs.map((t) => t.report()) })),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
