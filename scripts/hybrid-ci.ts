#!/usr/bin/env bun
/** Local shadow evidence only. No input to this program can certify a hosted job. */
import { access, constants, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CONTAINER_HELPER_SOURCE_DIGEST_PATH,
  containerHelperDistPath,
  containerHelperSourceDigest,
} from "@lando/container-runtime/container-helper/source";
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

const report = async (directory: string, files: readonly string[]) => {
  const bytes = await readArtifact(join(directory, "unit.xml"), 64 * 1024 * 1024);
  const summary = summarizeUnitReport(new TextDecoder("utf-8", { fatal: true }).decode(bytes), files);
  return { ...summary, xmlDigest: digest(bytes) };
};

const capture = async (target: Plan, output: string) => {
  const directory = join(await realpath(dirname(output)), basename(output));
  if (directory === root || directory.startsWith(root + sep))
    throw new Refusal("capture outside the checkout");
  await mkdir(directory, { mode: 0o700 });
  const started = Date.now();
  const env = {
    ...scrubLiveEnvironment(process.env).env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    [TEST_RESULTS_DIR_ENV]: directory,
    LANDO_TEST_USE_REAL_ROOTS: undefined,
    LANDO_TEST_SHARD_TIMINGS: undefined,
  };
  const child = Bun.spawn([process.execPath, "run", "test:unit:shard", target.inputs.shard], {
    cwd: root,
    env,
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    child.kill();
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const status = await child.exited;
    const elapsedMs = Date.now() - started;
    if (cancelled || child.signalCode || status !== 0 || elapsedMs <= 0)
      throw new Refusal("shard failed or cancelled");
    const result = await report(directory, target.files);
    if (!isDeepStrictEqual(target, await plan(target.inputs.shard)))
      throw new Refusal("shard inputs changed");
    if (cancelled) throw new Refusal("cancelled");
    const receipt = { ...target, result, started, elapsedMs, exitCode: 0 };
    await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    if (result.skipped) process.exitCode = 1;
    return { state: result.skipped ? "captured-with-skips" : "captured", ...result, elapsedMs };
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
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

const main = async ([action, shard, first, second, ...extra]: string[]) => {
  if (
    !shard ||
    extra.length ||
    !(
      (action === "plan" && !first) ||
      (action === "capture" && first && !second) ||
      (action === "compare" && first && second)
    )
  )
    throw new Refusal("usage: plan SHARD | capture SHARD NEW_DIR | compare SHARD LOCAL_DIR REFERENCE_DIR");
  const target = await plan(shard);
  if (action === "plan") return { state: "plan", ...target.inputs };
  if (action === "capture" && first) return capture(target, resolve(first));
  if (!first || !second) throw new Refusal("missing inputs");
  return compareEvidence(target, first, second);
};

export const compareEvidence = async (target: Plan, first: string, second: string) => {
  const local = await checkEvidence(target, first);
  if (!(await Bun.file(join(second, "receipt.json")).exists())) {
    const hosted = await report(second, target.files);
    if (hosted.caseDigest !== local.result.caseDigest) throw new Refusal("case mismatch");
    throw new Refusal("matching cases only: missing reference provenance");
  }
  const reference = await checkEvidence(target, second);
  if (local.started === reference.started) throw new Refusal("duplicate capture");
  if (local.result.caseDigest !== reference.result.caseDigest) throw new Refusal("case mismatch");
  if (local.result.skipped || reference.result.skipped) throw new Refusal("skipped cases");
  return {
    state: "matching-observations",
    cases: local.result.cases,
    localMs: local.elapsedMs,
    referenceMs: reference.elapsedMs,
  };
};

if (import.meta.main) {
  const advisory = { advisory: true, hostedSuccessVerified: false, reusable: false };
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
