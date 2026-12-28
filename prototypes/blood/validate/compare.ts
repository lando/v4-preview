// Test harness only. No CLI, plugin discovery, source evaluation or provider calls.
import { deepStrictEqual, strictEqual } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const canonical = ".lando.yml";
const layered = {
  ".lando.base.yml": "name: base\nservices:\n  web:\n    type: nginx\n    port: 80\n",
  ".lando.dist.yml": "name: dist\nservices:\n  db:\n    type: mysql\n",
  ".lando.upstream.yml": "name: upstream\nservices:\n  web:\n    type: apache\n",
  [canonical]: "name: app\nservices:\n  web:\n    port: 8080\n",
  ".lando.local.yml": "name: local\nservices:\n  web:\n    port: 9090\n",
  ".lando.user.yml": "name: personal\n",
};
const cases: [string, Record<string, string>, number][] = [
  ["six layers", layered, 0],
  // landofile/test/lint-route-fields.test.ts
  ["single", { [canonical]: "name: source\nservices:\n  web:\n    type: nginx\n" }, 0],
  // sdk/test/landofile/duplicate-keys.test.ts
  ["duplicate", { [canonical]: "name: first\nname: second\n" }, 1],
  ["nested duplicate", { [canonical]: "services:\n  web:\n    type: nginx\n  web:\n    type: apache\n" }, 1],
  // landofile/test/validation-issues.test.ts
  ["typo", { [canonical]: "services:\n  web:\n    imgae: node\n" }, 1],
  ["invalid lower layer", { ".lando.base.yml": "name: true\n", [canonical]: "name: app\n" }, 1],
  ["zero port", { [canonical]: "services:\n  web:\n    port: 0\n" }, 1],
  ["port range", { [canonical]: "services:\n  web:\n    port: 65536\n" }, 1],
];

// Native refusal checks never evaluate these inputs with any other loader.
const refusals: [string, Record<string, string>, number][] = [
  ["TypeScript layer", { [canonical]: "name: app\n", ".lando.user.ts": "fixture" }, 2],
  ["include", { [canonical]: "include: fixture\n" }, 2],
  ["recipe", { [canonical]: "recipe: fixture\n" }, 2],
  ["layer size", { [canonical]: "#".repeat(65537) }, 2],
];

// Each prefix gives the newly added layer a turn as the winning name.
for (let n = 2; n < Object.keys(layered).length; n++) {
  cases.push([`first ${n} layers`, Object.fromEntries(Object.entries(layered).slice(0, n)), 0]);
}

async function sdk(cwd: string) {
  const { LANDOFILE_LAYER_ORDER, parseLandofile, decodeLandofileLayer, mergeLandofiles, isPlainRecord } =
    await import("@lando/sdk/landofile");
  const { Effect } = await import("effect");
  const decoded = [];
  // Only these plain fixtures have unique scalar lines. Never infer provenance this way in Lando.
  const locations = new Map<string, string>();
  for (const layer of LANDOFILE_LAYER_ORDER) {
    const file = layer === "canonical" ? canonical : `.lando.${layer}.yml`;
    const input = Bun.file(join(cwd, file));
    if (!(await input.exists())) continue;
    const content = await input.text();
    const result = await Effect.runPromise(
      parseLandofile({ cwd, file, content }).pipe(
        Effect.flatMap((value) => decodeLandofileLayer(file, value)),
        Effect.result,
      ),
    );
    const lines = content.split("\n");
    const site = (i: number) => `${file}:${i + 1}:${(lines[i] ?? "").search(/\S/) + 1}`;
    if (result._tag === "Failure") {
      const e = result.failure;
      const location =
        e._tag === "LandofileParseError"
          ? `${file}:${e.line}:${e.column}`
          : site(lines.findIndex((line) => line.trim().startsWith(`${e.issues[0]?.path.at(-1)}:`)));
      console.log(e._tag, location);
      return 1;
    }
    decoded.push(result.success);
    lines.forEach((line, i) => {
      if (!line.includes(": ")) return;
      strictEqual(locations.has(line.trim()), false, "use unique fixture scalar lines");
      locations.set(line.trim(), site(i));
    });
  }
  const merged = mergeLandofiles(decoded);
  const count = isPlainRecord(merged.services) ? Object.keys(merged.services).length : 0;
  console.log(`OK layers=${decoded.length} services=${count}`);
  function visit(record: Record<string, unknown>, prefix = "") {
    for (const [key, value] of Object.entries(record)) {
      if (isPlainRecord(value)) visit(value, `${prefix}${key}.`);
      else console.log(prefix + key, locations.get(`${key}: ${value}`));
    }
  }
  visit(merged);
  return 0;
}

function run(cmd: string[], expected: number) {
  const start = performance.now();
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd);
  const ms = performance.now() - start;
  strictEqual(exitCode, expected, stderr.toString() + stdout.toString());
  const output = (stdout.toString() + stderr.toString()).trim();
  return { ms, lines: expected === 0 ? output.split("\n").sort() : output.split(/\s+/).slice(0, 2) };
}

function compare(binary: string, unified: boolean) {
  for (const [label, files, expected] of [...cases, ...refusals]) {
    const cwd = mkdtempSync(join(tmpdir(), "blood-validate-"));
    try {
      for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text);
      const sdkCmd = [process.execPath, import.meta.path, "--sdk", cwd];
      const nativeCmd = [resolve(binary), ...(unified ? ["validate"] : []), cwd];
      if (expected === 2) {
        strictEqual(run(nativeCmd, expected).lines[0], "Unsupported");
        console.log("refused", label);
        continue;
      }
      const ref = run(sdkCmd, expected);
      const native = run(nativeCmd, expected);
      deepStrictEqual(native.lines, ref.lines, label);
      console.log("pass", label, native.lines.join(" | "));
      if (files !== layered) continue;
      for (const [name, command, first] of [
        ["SDK", sdkCmd, ref],
        ["Blood", nativeCmd, native],
      ] as const) {
        const warm = Array.from({ length: 11 }, () => {
          const next = run(command, expected);
          deepStrictEqual(next.lines, ref.lines);
          return next.ms;
        }).sort((a, b) => a - b);
        console.log(
          `${name} first ${first.ms.toFixed(3)} ms, median of 11 fresh repeats ${warm[5]?.toFixed(3)} ms`,
        );
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

const [, , target, directory] = process.argv;
if (target === "--sdk" && directory) process.exitCode = await sdk(directory);
else if (target && (!directory || directory === "--unified")) compare(target, !!directory);
else throw new Error("Usage: bun compare.ts PATH_TO_NATIVE_BINARY [--unified]");
