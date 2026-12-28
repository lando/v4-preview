// Development oracle only. Compare entire authored trees, including array order and scalar types.
import { deepStrictEqual, equal } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { decodeLandofileLayer } from "../../sdk/src/landofile/layer-decode.ts";
import { LANDOFILE_LAYER_ORDER } from "../../sdk/src/landofile/layer-order.ts";
import { normalizeEnvironmentSites } from "../../sdk/src/landofile/normalize-environment-sites.ts";
import { mergeLandofiles } from "../../sdk/src/landofile/overlay-merge.ts";
import { withValueOrigins } from "../../sdk/src/landofile/overlay-origins.ts";
import { parseLandofile } from "../../sdk/src/landofile/parser.ts";
import { LandofileShape } from "../../sdk/src/schema/landofile.ts";
import { formatValidationIssuePath } from "../../sdk/src/schema/validation-issue-path.ts";
import { directiveCases } from "./directive-cases.ts";
import { portCases } from "./port-cases.ts";
import { refinementCases } from "./refinement-cases.ts";
import { strictCases } from "./strict-cases.ts";

if (!Bun.argv[2] || !Bun.argv[3]) throw Error("Pass strict and experimental config binaries");
const experimental = resolve(Bun.argv[3]);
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
function invoke(mode: string, dir: string, executable = binary) {
  const run = Bun.spawnSync([executable, mode, dir], { cwd, timeout: 3000 });
  if (run.signalCode || run.exitCode === null || ![0, 1, 2].includes(run.exitCode))
    throw Error(`crash ${dir} ${run.signalCode} ${run.stderr}`);
  return {
    code: run.exitCode,
    data: JSON.parse(
      (run.exitCode && !(mode === "diagnose" && run.stdout.length) ? run.stderr : run.stdout).toString(),
    ),
  };
}

const serviceInput = (body: string) =>
  `services:\n  web:\n    image: alpine\n    ${body.replaceAll("\n", "\n    ")}\n`;
const transformPaths = [
  "logs: [{path: '/'}]",
  "logs: [{path: '/tmp/console'}]",
  "logs: [{path: '/tmp/file.log/'}]",
  "gpus: [{driver: demo, options: [bad]}]",
  "deploy: {resources: {reservations: {devices: [{capabilities: [gpu], options: [bad]}]}}}",
].map(serviceInput);
const transforms = [
  "labels: {__proto__: denied}",
  "depends_on: {__proto__: {condition: service_started}}",
  "environment: {D: 0.000000001, E: 1000000000000000000000, X: {_tag: BoundText, parts: [foo, bar]}}",
  "environment: {X: {_tag: BoundText, parts: [{reference: EXAMPLE, encoding: raw}]}}",
  "group_add: 35",
  "devices: ['/dev/fuse:/dev/fuse:rm', 'C:\\demo:/mnt/example']",
  "devices: ['/dev/fuse']",
  "devices: ['/dev/fuse:/mnt:z']",
  "devices: [':/mnt:r']",
  "dns: 127.0.0.1\ncap_add: NET_ADMIN\ncap_drop: ALL\nsecurity_opt: no-new-privileges",
  "ulimits: {nofile: 1024, nproc: '-1'}",
  "ulimits: {nofile: '9007199254740992'}",
  "dns_search: example.test\ndns_opt: rotate\ntmpfs: /run",
  "gpus: [{driver: demo, options: [x=y, a=b=c]}]",
  "deploy: {resources: {reservations: {devices: [{capabilities: [gpu], options: [k=v]}]}}}",
  "environment: [A=one, A=two, B=three=four]\nlabels: [a, b=]",
  "environment: {COUNT: 3, FLAG: true}\nlabels: {EMPTY: null}",
  "build: {args: []}",
].map(serviceInput);
transforms.push(
  "tooling: {demo: {cmd: test, deprecated: {since: '1.0.0', note: old, severity: info, removeIn: '2.0.0'}}}",
  "tooling: {demo: {cmd: test, deprecated: {since: '2.0.0', note: old, removeIn: '1.0.0'}}}",
  "tooling: {demo: {cmd: test, flags: {x: {deprecated: {since: '1.0.0', note: old}}}, args: {y: {deprecated: {since: '1.0.0', note: old}}}}}",

  "toolingDefaults:\n  env: []\n",
  "toolingDefaults:\n  env: {FLAG: false, COUNT: 2}\n",
  "tooling:\n  demo:\n    cmds: [{cmd: test, env: {NUMBER: 3}}]\n    env: {FLAG: true}\n",
  "events:\n  post-start:\n    - cmd: test\n      env: {COUNT: 1}\n",
);

function characterize(dir: string, group: string, sdkValid: boolean) {
  const strict = invoke("validate", dir);
  if (strict.code !== 2) return { ...strict, build: "strict" };
  equal(strict.data.tag, "Unsupported");
  equal(strict.data.message.startsWith("Native validation cannot conclusively check "), true, dir);
  count(group + (sdkValid ? "ValidRefused" : "InvalidRefused"));
  return { ...invoke("validate", dir, experimental), build: "experimental" };
}

function compareStrict(dir: string) {
  const file = join(dir, ".lando.yml");
  for (const { content, decision, path } of strictCases) {
    writeFileSync(file, content);
    const input = Effect.runSync(parseLandofile({ file, content, cwd: dir }));
    const result = Effect.runSyncExit(decodeLandofileLayer(file, input));
    if (decision !== "unknown") equal(result._tag === "Success", decision === "accept", content);
    if (result._tag === "Failure") {
      const reason = result.cause.reasons[0];
      if (reason?._tag !== "Fail" || reason.error._tag !== "LandofileValidationError") throw Error(path);
      deepStrictEqual(
        reason.error.issues.map((i) => formatValidationIssuePath(i.path)),
        [path],
      );
    }
    const strict = invoke("validate", dir);
    const expected = decision === "accept" ? 0 : decision === "reject" ? 1 : 2;
    equal(strict.code, expected, content);
    if (result._tag === "Success" && expected === 0) {
      deepStrictEqual(strict.data, result.value, content);
    } else {
      equal(strict.data.tag, expected === 2 ? "Unsupported" : "LandofileValidationError", content);
      equal(strict.data.path, path, content);
    }
    const report = invoke("diagnose", dir);
    equal(report.code, expected, content);
    equal(report.data.inconclusive, expected === 2, content);
    equal(report.data.truncated, false, content);
    count(
      expected === 2
        ? result._tag === "Success"
          ? "strictValidRefused"
          : "strictInvalidRefused"
        : expected === 0
          ? "strictAccepted"
          : "strictRejected",
    );
  }
}

function compareControls(dir: string) {
  mkdirSync(dir);
  const file = join(dir, ".lando.yml");
  for (const [group, cases] of Object.entries({
    directives: directiveCases,
    ports: portCases,
    refinements: refinementCases,
    transformPaths,
    transforms,
  })) {
    for (const [index, content] of cases.entries()) {
      writeFileSync(file, content);
      const input = Effect.runSync(parseLandofile({ file, content, cwd: dir }));
      const result = Effect.runSyncExit(decodeLandofileLayer(file, input));
      const actual = characterize(dir, "control", result._tag === "Success");
      const context = `${group}[${index}]`;
      if (result._tag === "Failure") {
        equal(actual.code, 1, context);
        equal(actual.data.tag, "LandofileValidationError", context);
        if (group === "directives" || group === "transformPaths") {
          const reason = result.cause.reasons[0];
          if (reason?._tag !== "Fail" || reason.error._tag !== "LandofileValidationError")
            throw Error(context);
          const first = reason.error.issues[0];
          if (!first) throw Error(context);
          equal(actual.data.path, formatValidationIssuePath(first.path), context);
          if (group === "directives") {
            equal(actual.data.message, first.message, context);
            equal(actual.data.remediation, reason.error.remediation, context);
          }
        }
        count(`${actual.build}.${group}Rejected`);
      } else {
        equal(actual.code, 0, context);
        deepStrictEqual(
          actual.data,
          group === "directives" ? mergeLandofiles([result.value as Record<string, unknown>]) : result.value,
          context,
        );
        count(`${actual.build}.${group}Decoded`);
      }
    }
  }
}

// These failures happen before parse/merge, in the capability-bearing package.
function checkAcquisition(dir: string) {
  mkdirSync(dir);
  const file = join(dir, ".lando.yml");
  const missing = invoke("validate", dir);
  equal(missing.code, 1);
  equal(missing.data.tag, "LandofileNotFoundError");
  writeFileSync(file, new Uint8Array(1048577));
  const oversized = invoke("validate", dir);
  equal(oversized.code, 1);
  equal(oversized.data.tag, "LandofileParseError");
  equal(oversized.data.message, "Landofile exceeds the maximum input size: 1048577 bytes > 1048576 bytes");
  equal(oversized.data.remediation, "Split the document or raise the configured maximum input size.");
  writeFileSync(file, new Uint8Array([0xff]));
  const encoding = invoke("validate", dir);
  equal(encoding.code, 1);
  equal(encoding.data.tag, "LandofileParseError");
  equal(encoding.data.message, "Invalid encoding.");
  unlinkSync(file);
  writeFileSync(join(dir, "target.yml"), "name: demo\n");
  symlinkSync("target.yml", file);
  const symlink = invoke("validate", dir);
  equal(symlink.code, 2);
  equal(symlink.data.tag, "InputError");
}

function compareDiagnostics(dir: string) {
  const file = join(dir, ".lando.yml");
  const content = `name: 9
services:
  web.app:
    ports: [bad]
    imgae: busybox
    image: Uppercase/App
    environment: [NO, =invalid, F=value]
    dns: false
  x:
    devices: [broken]
    expose: [bad]
`;
  writeFileSync(file, content);
  const input = Effect.runSync(parseLandofile({ file, content, cwd: dir }));
  const result = Effect.runSyncExit(decodeLandofileLayer(file, input));
  if (result._tag !== "Failure") throw Error("Expected invalid SDK input");
  const reason = result.cause.reasons[0];
  if (reason?._tag !== "Fail" || reason.error._tag !== "LandofileValidationError")
    throw Error("Expected schema issues");
  const actual = invoke("diagnose", dir);
  equal(actual.code, 1);
  equal(actual.data.truncated, false);
  deepStrictEqual(
    actual.data.issues.map((issue: { path: string }) => issue.path).sort(),
    reason.error.issues.map((issue) => formatValidationIssuePath(issue.path)).sort(),
  );
  writeFileSync(file, Array.from({ length: 65 }, (_, i) => `unknown${i}: true`).join("\n"));
  const bounded = invoke("diagnose", dir);
  equal(bounded.code, 2);
  equal(bounded.data.inconclusive, true);
  equal(bounded.data.truncated, true);
  equal(bounded.data.issues.length, 64);
}

const scratch = mkdtempSync(join(tmpdir(), "lando-config-"));
try {
  checkAcquisition(join(scratch, "acquisition"));
  compareControls(join(scratch, "controls"));
  compareDiagnostics(join(scratch, "controls"));
  compareStrict(join(scratch, "controls"));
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
    const check = characterize(copy, "fixture", valid);
    if ((check.code === 0) !== valid) {
      count("schemaMismatch");
      console.error("schemaMismatch", dir, valid, check.data.path, check.data.message);
    } else if (decoded._tag === "Success") {
      try {
        deepStrictEqual(check.data, decoded.value);
        count(`${check.build}.fixtureDecoded`);
      } catch (e) {
        count("decodedMismatch");
        console.error("decodedMismatch", dir, String(e).slice(0, 900));
      }
    } else {
      equal(check.data.tag, "LandofileValidationError");
      count(`${check.build}.fixtureRejected`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(dirs.size, totals);
equal((totals["strict.fixtureDecoded"] ?? 0) > 0 && (totals["strict.fixtureRejected"] ?? 0) > 0, true);
// The tracked fixture corpus must stay conclusive. Dedicated controls above
// separately exercise the unsupported boundaries.
equal((totals["strict.fixtureDecoded"] ?? 0) + (totals["strict.fixtureRejected"] ?? 0), totals.equal);
if (
  totals.diagnosticMismatch ||
  totals.decodedMismatch ||
  totals.parseMismatch ||
  totals.foldRejected ||
  totals.different ||
  totals.schemaMismatch
)
  process.exitCode = 1;
