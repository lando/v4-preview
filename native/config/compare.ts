// Development oracle only. Compare entire authored trees, including array order and scalar types.
import { deepStrictEqual, equal } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { LANDOFILE_LAYER_ORDER } from "../../sdk/src/landofile/layer-order.ts";
import { normalizeEnvironmentSites } from "../../sdk/src/landofile/normalize-environment-sites.ts";
import { mergeLandofiles } from "../../sdk/src/landofile/overlay-merge.ts";
import { withValueOrigins } from "../../sdk/src/landofile/overlay-origins.ts";
import { parseLandofile } from "../../sdk/src/landofile/parser.ts";
import { LandofileShape } from "../../sdk/src/schema/landofile.ts";

if (!Bun.argv[2]) throw Error("Pass a compiled config binary");
const binary = resolve(Bun.argv[2]);
const cwd = resolve(import.meta.dir, "../..");
const paths = Bun.spawnSync(["git", "ls-files", "-z"], { cwd });
equal(paths.exitCode, 0);
const files = new Set(paths.stdout.toString().split("\0"));
const dirs = new Set(
  [...files]
    .filter((p) => /(?:^|\/)\.lando(?:\.(base|dist|upstream|local|user))?\.yml$/.test(p))
    .map(dirname),
);
const validate = Schema.decodeUnknownExit(LandofileShape, { onExcessProperty: "error" });
const totals: Record<string, number> = {};
function count(name: string) {
  totals[name] = (totals[name] ?? 0) + 1;
}
function invoke(mode: string, dir: string) {
  const run = Bun.spawnSync([binary, mode, dir], { cwd, timeout: 3000 });
  if (run.signalCode || run.exitCode === null || ![0, 1, 2].includes(run.exitCode))
    throw Error(`crash ${dir} ${run.signalCode} ${run.stderr}`);
  return { code: run.exitCode, data: JSON.parse((run.exitCode ? run.stderr : run.stdout).toString()) };
}
const scratch = mkdtempSync(join(tmpdir(), "lando-config-"));
try {
  const example = join(scratch, "synthetic");
  mkdirSync(example);
  const inputs = [
    "name: demo\nservices:\n  web.app:\n    image: alpine\n    init: 'yes'\n    extra_hosts: ['api:127.0.0.1', 'api=::1']\n    sysctls: [vm.test=on]\n    environment: [A=one, B=two]\n    volumes: [{type: bind, source: ./data, target: /app}]\n    shm_size: 1.5GiB\n",
    "x-defaults: &defaults {key: true}\nx-data:\n  <<: *defaults\n  level: 3\nservices:\n  web.app:\n    environment: {A: 2}\n",
    "x-data:\n  level: !override false\nservices:\n  web.app:\n    environment:\n      B: !reset\n",
  ];
  const stems = [".lando.base.yml", ".lando.yml", ".lando.local.yml"];
  const synthetic = inputs.map((content, i) => {
    const stem = stems[i];
    if (!stem) throw Error("Missing synthetic layer name");
    const file = join(example, stem);
    writeFileSync(file, content);
    return Effect.runSync(parseLandofile({ file, content, cwd: example }));
  });
  const tree = mergeLandofiles(synthetic);
  deepStrictEqual(invoke("fold", example).data, tree);
  deepStrictEqual(invoke("validate", example).data, Schema.decodeUnknownSync(LandofileShape)(tree));
  const origins = invoke("origins", example).data.children.services.children["web.app"].children;
  equal(origins.image.layer, "base");
  equal(origins.environment.children.A.layer, "canonical");
  equal(origins.environment.deleted.B.layer, "local");
  const omitted = Bun.spawnSync([binary, "fold", example, "--no-local-overrides"]);
  equal(omitted.exitCode, 0);
  deepStrictEqual(JSON.parse(omitted.stdout.toString()), mergeLandofiles(synthetic.slice(0, 2)));
  for (const dir of dirs) {
    const copy = join(scratch, dir);
    mkdirSync(copy, { recursive: true });
    const layers = [];
    let ts = false;
    let invalid:
      | { line?: number | undefined; column?: number | undefined; message: string; remediation: string }
      | undefined;
    for (const layer of LANDOFILE_LAYER_ORDER) {
      const stem = join(dir, layer === "canonical" ? ".lando" : `.lando.${layer}`);
      if (files.has(`${stem}.ts`)) {
        ts = true;
        writeFileSync(join(scratch, `${stem}.ts`), "");
      }
      const file = `${stem}.yml`;
      if (!files.has(file)) continue;
      const content = await Bun.file(join(cwd, file)).text();
      writeFileSync(join(scratch, file), content);
      const result = Effect.runSyncExit(parseLandofile({ file, content, cwd: dir }));
      if (result._tag === "Failure") {
        const reason = result.cause.reasons[0];
        if (reason?._tag !== "Fail") throw Error("SDK parser defect");
        invalid ??= reason.error;
      } else layers.push(result.value);
    }
    const fold = invoke("fold", copy);
    if (ts) {
      equal(["Unsupported", "LandofileFormConflictError"].includes(fold.data.tag), true);
      count("typescript");
      continue;
    }
    if (invalid) {
      if (fold.data.tag === "LandofileParseError") {
        count("parseRejected");
        const { line, column, message, remediation } = invalid;
        const actual = fold.data;
        if (
          line !== actual.line ||
          column !== actual.column ||
          message !== actual.message ||
          remediation !== actual.remediation.replace(`${scratch}/`, "")
        ) {
          count("diagnosticMismatch");
          console.error(
            "diagnosticMismatch",
            dir,
            line,
            column,
            message,
            actual.line,
            actual.column,
            actual.message,
          );
        }
      } else {
        count("parseMismatch");
        console.error("parseMismatch", dir, fold.data.tag);
      }
      continue;
    }
    const unkeyed: string[] = [];
    const expected = normalizeEnvironmentSites(
      withValueOrigins(mergeLandofiles(layers), () => null),
      (list) => {
        for (const i of list.invalid) unkeyed.push(`${list.path.join(".")}[${i}]`);
      },
    ).value;
    if (unkeyed.length) {
      equal(fold.code, 1);
      equal(fold.data.tag, "LandofileValidationError");
      equal(fold.data.path, unkeyed[0]);
      count("invalidAssignment");
      continue;
    }
    if (fold.code !== 0) {
      count("foldRejected");
      console.error("foldRejected", dir, fold.data);
      continue;
    }
    try {
      deepStrictEqual(fold.data, expected);
      count("equal");
    } catch (e) {
      count("different");
      console.error("different", dir, String(e).slice(0, 700));
      continue;
    }
    const decoded = validate(expected);
    const valid = decoded._tag === "Success";
    const check = invoke("validate", copy);
    if ((check.code === 0) !== valid) {
      count("schemaMismatch");
      console.error("schemaMismatch", dir, valid, check.data.path, check.data.message);
    } else if (decoded._tag === "Success") {
      try {
        deepStrictEqual(check.data, decoded.value);
        count("valid");
      } catch (e) {
        count("decodedMismatch");
        console.error("decodedMismatch", dir, String(e).slice(0, 900));
      }
    } else {
      equal(check.data.tag, "LandofileValidationError");
      count("invalid");
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(dirs.size, totals);
equal((totals.valid ?? 0) > 0 && (totals.invalid ?? 0) > 0, true);
if (
  totals.diagnosticMismatch ||
  totals.decodedMismatch ||
  totals.parseMismatch ||
  totals.foldRejected ||
  totals.different ||
  totals.schemaMismatch
)
  process.exitCode = 1;
