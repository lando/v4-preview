import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareEvidence, compareHosted, hostedObservation } from "../../../scripts/hybrid-ci.ts";
import { summarizeUnitReport } from "../../../scripts/hybrid-ci-junit.ts";

const files = ["sample.test.ts"];
const target = {
  inputs: {
    version: 1,
    job: "unit-tests-linux-x64-shard",
    shard: "1/4",
    command: "bun run test:unit:shard 1/4",
    source: { commit: "a".repeat(40), tree: "b".repeat(40), parents: ["c".repeat(40), "d".repeat(40)] },
    platform: "linux-x64",
    osRelease: "os",
    bun: "pin",
    bunDigest: "binary",
    lock: "lock",
    timings: "weights",
    buildInputs: "generated",
    helperSource: "source",
    helpers: ["x64", "arm64"],
    fileCount: 1,
    fileDigest: new Bun.CryptoHasher("sha256").update(JSON.stringify(files)).digest("hex"),
  },
  files,
};

const save = async (dir: string, start: number, override: object = {}, name = "one", skip = false) => {
  const counts = `tests="1" failures="0" skipped="${skip ? 1 : 0}"`;
  const properties = `<properties><property name="ci" value="https://github.com/lando/v4-preview/actions/runs/123"/><property name="commit" value="${target.inputs.source.commit}"/></properties>`;
  const xml = `<testsuites name="bun test" ${counts}><testsuite name="sample.test.ts" file="sample.test.ts" ${counts}>${properties}<testcase name="${name}" file="sample.test.ts" line="1">${skip ? "<skipped/>" : ""}</testcase></testsuite></testsuites>`;
  const result = {
    ...summarizeUnitReport(xml, target.files),
    xmlDigest: new Bun.CryptoHasher("sha256").update(xml).digest("hex"),
  };
  await Bun.write(join(dir, "unit.xml"), xml);
  await Bun.write(
    join(dir, "receipt.json"),
    JSON.stringify({ ...target, started: start, elapsedMs: 12, exitCode: 0, result, ...override }),
  );
  return result;
};

test("shadow comparisons bind the current plan, actual reports and distinct attempts", async () => {
  const root = await mkdtemp(join(tmpdir(), "hybrid-test-"));
  const first = join(root, "local");
  const second = join(root, "reference");
  const compare = () => compareEvidence(target, first, second);
  try {
    await save(first, 1);
    await save(second, 2);
    expect((await compare()).state).toBe("matching-observations");
    await expect(compareEvidence(target, first, first)).rejects.toThrow("duplicate");
    await Bun.write(join(second, "unit.xml"), `${await Bun.file(join(first, "unit.xml")).text()}\n`);
    await expect(compare()).rejects.toThrow("digest");
    for (const override of [
      { exitCode: 1 },
      { cancelled: true },
      { hostedSuccessVerified: true },
      { elapsedMs: 0 },
      { files: [] },
      ...[
        { source: { ...target.inputs.source, parents: [...target.inputs.source.parents].reverse() } },
        { source: { ...target.inputs.source, tree: "e".repeat(40) } },
        { shard: "2/4" },
        { helpers: [] },
        { lock: "other" },
        { bunDigest: "other" },
        { buildInputs: "other" },
        { command: "other" },
      ].map((change) => ({ inputs: { ...target.inputs, ...change } })),
    ]) {
      await save(second, 2, override);
      await expect(compare()).rejects.toThrow();
    }
    await save(second, 2, {}, "different");
    expect(await compare()).toMatchObject({
      state: "incomparable",
      casesMatch: false,
      reasons: ["case mismatch"],
    });
    await save(second, 2, {}, "one", true);
    expect((await compare()).reasons).toEqual(["case mismatch", "skipped cases"]);
    await save(first, 1, {}, "one", true);
    const skipped = await compare();
    expect(skipped).toMatchObject({
      state: "matching-cases-incomplete",
      casesMatch: true,
      reasons: ["skipped cases"],
      local: { cases: 1, skipped: 1 },
      reference: { cases: 1, skipped: 1 },
    });
    expect(skipped.local.caseDigest).toBe(skipped.reference.caseDigest);
    await rm(join(second, "receipt.json"));
    expect((await compare()).reasons).toEqual(["skipped cases", "missing reference provenance"]);
    await save(first, 1);
    await save(second, 2);
    await rm(join(second, "receipt.json"));
    const xml = await compare();
    expect(xml).toMatchObject({
      state: "matching-cases-incomplete",
      casesMatch: true,
      reasons: ["missing reference provenance"],
      reference: { cases: 1, skipped: 0, xmlDigest: xml.local.xmlDigest },
    });
    expect(xml.referenceMs).toBeUndefined();
    expect(JSON.stringify(xml)).not.toContain("sample.test.ts");
    await Bun.write(join(second, "unit.xml"), "<private-sentinel>");
    await expect(compare()).rejects.toThrow("invalid or unsuccessful unit report");
    await rm(join(first, "unit.xml"));
    await expect(compare()).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hosted summaries expose only shard evidence and never establish hosted success", async () => {
  const root = await mkdtemp(join(tmpdir(), "hybrid-hosted-"));
  const summary = join(root, "summary.json");
  const { job, shard, command, source, fileCount, fileDigest } = target.inputs;
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "lando/v4-preview",
    GITHUB_WORKFLOW: "ci",
    GITHUB_JOB: job,
    GITHUB_SHA: source.commit,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "2",
    PRIVATE_VALUE: "private-env",
  };
  try {
    const result = await save(root, 1, {}, "private-name");
    await rm(join(root, "receipt.json"));
    const observation = await hostedObservation(target, root, env);
    expect(observation).toEqual({
      advisory: true,
      reusable: false,
      hostedSuccessVerified: false,
      state: "hosted-observation",
      runId: "123",
      attempt: "2",
      job,
      shard,
      command,
      source,
      fileCount,
      fileDigest,
      inputsDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      result,
    });
    for (const change of [
      { GITHUB_ACTIONS: "false" },
      { GITHUB_REPOSITORY: "other/fork" },
      { GITHUB_WORKFLOW: "other" },
      { GITHUB_JOB: "build" },
      { GITHUB_SHA: source.parents[1] },
      { GITHUB_RUN_ID: "0" },
      { GITHUB_RUN_ID: "124" },
      { GITHUB_RUN_ATTEMPT: "1.5" },
      { GITHUB_RUN_ID: "123\n::warning::private" },
    ])
      await expect(hostedObservation(target, root, { ...env, ...change })).rejects.toThrow();

    const compare = async (change: object = {}) => {
      await Bun.write(summary, JSON.stringify({ ...observation, ...change }));
      return compareHosted(target, root, summary);
    };
    await save(root, 1, {}, "private-name");
    const match = await compare();
    expect(match).toMatchObject({
      state: "matching-cases-incomplete",
      casesMatch: true,
      local: result,
      reference: result,
    });
    expect(JSON.stringify(match)).not.toMatch(/private-name|private-env|sample\.test\.ts/u);
    for (const change of [
      { hostedSuccessVerified: true },
      { reusable: true },
      { advisory: false },
      { exitCode: 0 },
      { state: "success" },
      { runId: "0" },
      { attempt: "-1" },
      { inputsDigest: "missing" },
      { source: { ...source, parents: [...source.parents].reverse() } },
      { source: { ...source, commit: source.parents[1] } },
      { source: { ...source, tree: "f".repeat(40) } },
      { job: "build" },
      { shard: "2/4" },
      { command: "other" },
      { fileCount: 2 },
      { fileDigest: "f".repeat(64) },
      { result: { ...result, cases: 0 } },
      { result: { ...result, skipped: 2 } },
      { result: { ...result, xmlDigest: "" } },
      { result: { ...result, failures: 1 } },
    ])
      await expect(compare(change)).rejects.toThrow();
    await Bun.write(summary, " ".repeat(4096) + JSON.stringify(observation));
    await expect(compareHosted(target, root, summary)).rejects.toThrow("invalid artifact");
    expect((await compare({ inputsDigest: "f".repeat(64) })).reasons).toContain("job inputs mismatch");
    await save(root, 2, {}, "different", true);
    const mismatch = await compare();
    expect(mismatch).toMatchObject({ state: "incomparable", casesMatch: false });
    expect(mismatch.reasons).toContain("case mismatch");
    expect(mismatch.reasons).toContain("skipped cases");
    const skipped = await compare(await hostedObservation(target, root, env));
    expect(skipped).toMatchObject({ state: "matching-cases-incomplete", casesMatch: true });
    expect(skipped.reasons).toContain("skipped cases");
    await Bun.write(join(root, "unit.xml"), "<private-sentinel>");
    await expect(hostedObservation(target, root, env)).rejects.toThrow("invalid or unsuccessful unit report");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const graceful of [true, false])
  test.skipIf(process.platform !== "linux")(
    graceful
      ? "capture allows forwarded termination cleanup and rejects a zero exit"
      : "capture forces a stuck launcher and nested writer to stop after forwarding",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "hybrid-interrupt-"));
      try {
        await Bun.write(
          join(cwd, "package.json"),
          JSON.stringify({ scripts: { "test:unit:shard": "bun run fixture.ts" } }),
        );
        await Bun.write(
          join(cwd, "fixture.ts"),
          `
      import {writeFileSync} from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync("forwarded", "yes");
        if (${graceful}) setTimeout(() => {
          writeFileSync("cleaned", "yes");
          process.exit(0);
        }, 100);
      });
      const writer = Bun.spawn(["/bin/sh","-c",'trap "" TERM; for i in $(seq 300); do echo x >> heartbeat; sleep 0.05; done']);
      await writer.exited;
    `,
        );
        const script = Bun.resolveSync("../../../scripts/hybrid-ci.ts", import.meta.dir);
        const probe = `import {runCaptureShard} from ${JSON.stringify(script)};
      try { await runCaptureShard(process.cwd(),"1/4",process.cwd(),750); }
      catch (error) { if (error.message === "shard failed or cancelled") process.exit(17); throw error; }`;
        const runner = Bun.spawn([process.execPath, "-e", probe], {
          cwd,
          env: { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: undefined },
          timeout: 8000,
          killSignal: "SIGKILL",
        });
        const size = () => Bun.file(join(cwd, "heartbeat")).size;
        try {
          for (let i = 0; i < 200 && !size(); i++) await Bun.sleep(20);
          expect(size()).toBeGreaterThan(0);
          runner.kill("SIGTERM");
          expect(await runner.exited).toBe(17);
          expect(await Bun.file(join(cwd, "forwarded")).exists()).toBe(true);
          expect(await Bun.file(join(cwd, "cleaned")).exists()).toBe(graceful);
          const stopped = size();
          await Bun.sleep(250);
          expect(size()).toBe(stopped);
        } finally {
          if (runner.exitCode === null && runner.signalCode === null) runner.kill();
          await runner.exited;
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    10000,
  );
