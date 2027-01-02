#!/usr/bin/env bun
/** Shadow evidence only. No input to this program can certify a hosted job. */
import { writeFileSync } from "node:fs";
import { access, constants, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CONTAINER_HELPER_SOURCE_DIGEST_PATH,
  containerHelperDistPath,
  containerHelperSourceDigest,
} from "@lando/container-runtime/container-helper/source";
import { defaultInterruptSignals } from "@lando/engine/runtime/process-signals";
import { compiledBinarySourceDigest } from "./compiled-binary-source-receipt.ts";
import { summarizeUnitReport } from "./hybrid-ci-junit.ts";
import { scrubLiveEnvironment } from "./test-live-environment.ts";
import { TEST_RESULTS_DIR_ENV } from "./test-results.ts";
import { collectShardedTestFiles, selectUnitShard, unitShardCommands } from "./test-shards.ts";
import { TEST_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";

const root = resolve(import.meta.dir, "..");
const digest = (bytes: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

class Refusal extends Error {}

const git = async (...args: string[]) => {
  const child = Bun.spawn(["git", "--no-replace-objects", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (status !== 0) throw new Refusal("git unavailable");
  return output.trim();
};

const revision = async () => {
  if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
    throw new Refusal("dirty checkout");
  const commit = await git("rev-parse", "HEAD");
  // Read original parent headers even in a depth-one Actions checkout.
  const object = await git("cat-file", "commit", commit);
  const headers = object.split("\n\n", 1)[0] ?? "";
  const tree = /^tree ([a-f0-9]{40})$/mu.exec(headers)?.[1];
  if (!tree) throw new Refusal("missing tree");
  const parents = Array.from(headers.matchAll(/^parent ([a-f0-9]{40})$/gmu), (m) => m[1]);
  return { commit, tree, parents };
};

const fileDigest = async (file: string) => {
  if (!(await lstat(file)).isFile()) throw new Refusal("missing prerequisite");
  const bytes = await readFile(file);
  if (!bytes.length) throw new Refusal("empty prerequisite");
  return digest(bytes);
};

const plan = async (shard: string) => {
  const command = unitShardCommands().find((value) => value === `bun run test:unit:shard ${shard}`);
  if (!command) throw new Refusal("invalid shard");
  const source = await revision();
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    (await Bun.file(join(root, ".bun-version")).text()).trim() !== Bun.version
  )
    throw new Refusal("requires linux-x64 and repository Bun version");
  await access(join(root, "sdk/dist/index.d.ts"), constants.R_OK);
  const helperSource = await containerHelperSourceDigest();
  if ((await Bun.file(CONTAINER_HELPER_SOURCE_DIGEST_PATH).text()).trim() !== helperSource)
    throw new Refusal("stale container helper");
  const helpers = await Promise.all(
    (["x64", "arm64"] as const).map(async (arch) => {
      const file = containerHelperDistPath(arch);
      await access(file, constants.X_OK);
      return fileDigest(file);
    }),
  );
  const timings = await readFile(join(root, TEST_TIMINGS_FILE));
  const files = selectUnitShard(
    await collectShardedTestFiles(root),
    shard,
    parseTestTimings(JSON.parse(timings.toString()), TEST_TIMINGS_FILE),
  );
  if (!files.length) throw new Refusal("empty shard");
  const inputs = {
    version: 1,
    job: "unit-tests-linux-x64-shard",
    shard,
    command,
    source,
    platform: "linux-x64",
    osRelease: digest(await readFile("/etc/os-release")),
    bun: Bun.version,
    bunDigest: await fileDigest(process.execPath),
    lock: await fileDigest(join(root, "bun.lock")),
    timings: digest(timings),
    buildInputs: await compiledBinarySourceDigest(root),
    helperSource,
    helpers,
    fileCount: files.length,
    fileDigest: digest(JSON.stringify(files)),
  };
  if (!isDeepStrictEqual(source, await revision())) throw new Refusal("checkout changed");
  return { inputs, files };
};

type Plan = Awaited<ReturnType<typeof plan>>;

const readArtifact = async (file: string, max: number) => {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > max) throw new Refusal("invalid artifact");
  return readFile(file);
};

const report = async (
  directory: string,
  files: readonly string[],
  hosted?: Parameters<typeof summarizeUnitReport>[2],
) => {
  const bytes = await readArtifact(join(directory, "unit.xml"), 64 * 1024 * 1024);
  try {
    const summary = summarizeUnitReport(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      files,
      hosted,
    );
    return { ...summary, xmlDigest: digest(bytes) };
  } catch {
    throw new Refusal("invalid or unsuccessful unit report");
  }
};

export const runCaptureShard = async (cwd: string, shard: string, directory: string, fallbackMs = 90_000) => {
  const started = Date.now();
  const env = {
    ...scrubLiveEnvironment(process.env).env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    [TEST_RESULTS_DIR_ENV]: directory,
    LANDO_TEST_USE_REAL_ROOTS: undefined,
    LANDO_TEST_SHARD_TIMINGS: undefined,
    BUN_FEATURE_FLAG_NO_ORPHANS: "1",
  };
  const child = Bun.spawn([process.execPath, "run", "test:unit:shard", shard], {
    cwd,
    detached: true,
    env,
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const cancel = (signal: NodeJS.Signals) => {
    if (fallback !== undefined) return;
    // Let Bun forward the interrupt to heavy-command. Its scope watchdog owns the
    // grace, stop, settlement and reap. Only force a stuck launcher after that window.
    child.kill(signal);
    fallback = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }, fallbackMs);
  };
  const signals = defaultInterruptSignals();
  for (const signal of signals) process.on(signal, cancel);
  try {
    const status = await child.exited;
    const elapsedMs = Date.now() - started;
    if (fallback !== undefined || child.signalCode || status !== 0 || elapsedMs <= 0)
      throw new Refusal("shard failed or cancelled");
    return { started, elapsedMs };
  } finally {
    clearTimeout(fallback);
    for (const signal of signals) process.off(signal, cancel);
  }
};

const capture = async (target: Plan, output: string) => {
  const directory = join(await realpath(dirname(output)), basename(output));
  if (directory === root || directory.startsWith(root + sep))
    throw new Refusal("capture outside the checkout");
  await mkdir(directory, { mode: 0o700 });
  const { started, elapsedMs } = await runCaptureShard(root, target.inputs.shard, directory);
  const result = await report(directory, target.files);
  if (!isDeepStrictEqual(target, await plan(target.inputs.shard))) throw new Refusal("shard inputs changed");
  const receipt = { ...target, result, started, elapsedMs, exitCode: 0 };
  writeFileSync(join(directory, "receipt.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  if (result.skipped) process.exitCode = 1;
  return { state: result.skipped ? "captured-with-skips" : "captured", ...result, elapsedMs };
};

// Reconstruct the envelope from this checkout and the actual artifact. No
// receipt field selects a command, revision, file path, or trusted issuer.
const checkEvidence = async (target: Plan, directory: string) => {
  const receipt = JSON.parse(
    (await readArtifact(join(directory, "receipt.json"), 2 * 1024 * 1024)).toString(),
  );
  const { started, elapsedMs } = receipt;
  if (![started, elapsedMs].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Refusal("invalid timing");
  if (!isDeepStrictEqual(target.inputs.source, receipt.inputs?.source))
    throw new Refusal("revision mismatch");
  if (!isDeepStrictEqual(target.inputs, receipt.inputs) || !isDeepStrictEqual(target.files, receipt.files))
    throw new Refusal("job inputs mismatch");
  const result = await report(directory, target.files);
  if (!isDeepStrictEqual(receipt, { ...target, result, started, elapsedMs, exitCode: 0 }))
    throw new Refusal("invalid receipt or report digest");
  return { result, started, elapsedMs };
};

type Summary = Awaited<ReturnType<typeof report>>;
const observationLimit = 4096;
const advisory = { advisory: true, hostedSuccessVerified: false, reusable: false };
const runNumber = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fingerprint = (target: Plan) => digest(JSON.stringify(target.inputs));

// Reconstruct every public field. Neither runner metadata nor arbitrary report
// attributes are safe to copy to the Actions log.
const observation = (
  { inputs }: Plan,
  runId: unknown,
  attempt: unknown,
  inputsDigest: unknown,
  result: Summary,
) => {
  if (!runNumber(runId) || !runNumber(attempt) || !isDigest(inputsDigest))
    throw new Refusal("invalid run context");
  const { cases, skipped, caseDigest, xmlDigest } = result;
  if (
    !Number.isSafeInteger(cases) ||
    cases < inputs.fileCount ||
    !Number.isSafeInteger(skipped) ||
    skipped < 0 ||
    skipped > cases ||
    !isDigest(caseDigest) ||
    !isDigest(xmlDigest)
  )
    throw new Refusal("invalid case summary");
  const { job, shard, command, source, fileCount, fileDigest } = inputs;
  const summary = {
    ...advisory,
    state: "hosted-observation",
    runId,
    attempt,
    job,
    shard,
    command,
    source,
    fileCount,
    fileDigest,
    inputsDigest,
    result: { cases, skipped, caseDigest, xmlDigest },
  };
  if (Buffer.byteLength(JSON.stringify(summary)) + 1 > observationLimit)
    throw new Refusal("oversized observation");
  return summary;
};

export const hostedObservation = async (target: Plan, directory: string, env: NodeJS.ProcessEnv) => {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== "lando/v4-preview" ||
    env.GITHUB_WORKFLOW !== "ci" ||
    env.GITHUB_JOB !== target.inputs.job ||
    !runNumber(env.GITHUB_RUN_ID) ||
    env.GITHUB_SHA !== target.inputs.source.commit
  )
    throw new Refusal("invalid hosted context");
  return observation(
    target,
    env.GITHUB_RUN_ID,
    env.GITHUB_RUN_ATTEMPT,
    fingerprint(target),
    await report(directory, target.files, { commit: target.inputs.source.commit, runId: env.GITHUB_RUN_ID }),
  );
};

export const compareHosted = async (target: Plan, directory: string, file: string) => {
  const local = await checkEvidence(target, directory);
  const raw = JSON.parse((await readArtifact(file, observationLimit)).toString());
  const reference = observation(target, raw.runId, raw.attempt, raw.inputsDigest, raw.result);
  if (!isDeepStrictEqual(raw, reference)) throw new Refusal("invalid observation or shard mismatch");
  const reasons = ["unverified hosted observation"];
  if (reference.inputsDigest !== fingerprint(target)) reasons.push("job inputs mismatch");
  return {
    ...comparison(local.result, reference.result, reasons),
    runId: reference.runId,
    attempt: reference.attempt,
  };
};

const main = async ([action, shard, first, second, ...extra]: string[]) => {
  if (
    !shard ||
    extra.length ||
    !(
      ((action === "plan" || action === "observe-hosted") && !first && !second) ||
      (action === "capture" && first && !second) ||
      ((action === "compare" || action === "compare-hosted") && first && second)
    )
  )
    throw new Refusal(
      "usage: plan SHARD | capture SHARD NEW_DIR | compare SHARD LOCAL_DIR REFERENCE_DIR | observe-hosted SHARD | compare-hosted SHARD LOCAL_DIR SUMMARY.json",
    );
  const target = await plan(shard);
  if (action === "plan") return { state: "plan", ...target.inputs };
  if (action === "observe-hosted") {
    const dir = process.env[TEST_RESULTS_DIR_ENV];
    if (!process.env.RUNNER_TEMP || dir !== join(process.env.RUNNER_TEMP, "lando-test-results"))
      throw new Refusal("missing hosted results");
    return hostedObservation(target, dir, process.env);
  }
  if (action === "capture" && first) return capture(target, resolve(first));
  if (!first || !second) throw new Refusal("missing inputs");
  if (action === "compare-hosted") {
    process.exitCode = 1;
    return compareHosted(target, first, second);
  }
  const comparison = await compareEvidence(target, first, second);
  if (comparison.state !== "matching-observations") process.exitCode = 1;
  return comparison;
};

export const compareEvidence = async (target: Plan, first: string, second: string) => {
  const local = await checkEvidence(target, first);
  const reference = (await Bun.file(join(second, "receipt.json")).exists())
    ? await checkEvidence(target, second)
    : undefined;
  if (local.started === reference?.started) throw new Refusal("duplicate capture");
  const result = reference?.result ?? (await report(second, target.files));
  return {
    ...comparison(local.result, result, reference ? [] : ["missing reference provenance"]),
    localMs: local.elapsedMs,
    referenceMs: reference?.elapsedMs,
  };
};

const comparison = (local: Summary, reference: Summary, limits: readonly string[]) => {
  const casesMatch =
    local.caseDigest === reference.caseDigest &&
    local.cases === reference.cases &&
    local.skipped === reference.skipped;
  const reasons = [];
  if (!casesMatch) reasons.push("case mismatch");
  if (local.skipped || reference.skipped) reasons.push("skipped cases");
  reasons.push(...limits);
  const state = !casesMatch
    ? "incomparable"
    : reasons.length
      ? "matching-cases-incomplete"
      : "matching-observations";
  return { state, casesMatch, reasons, local, reference };
};

if (import.meta.main) {
  try {
    console.log(JSON.stringify({ ...advisory, ...(await main(process.argv.slice(2))) }));
  } catch (error) {
    console.log(
      JSON.stringify({
        ...advisory,
        state: "incomparable",
        reason: error instanceof Refusal ? error.message : "missing or invalid input",
      }),
    );
    process.exitCode = 1;
  }
}
