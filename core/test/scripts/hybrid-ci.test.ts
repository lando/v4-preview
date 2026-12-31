import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareEvidence } from "../../../scripts/hybrid-ci.ts";
import { summarizeUnitReport } from "../../../scripts/hybrid-ci-junit.ts";

const target = {
  inputs: {
    version: 1,
    job: "unit-tests-linux-x64-shard",
    shard: "1/4",
    command: "bun run test:unit:shard 1/4",
    source: { commit: "merge", tree: "combined", parents: ["base", "head"] },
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
    fileDigest: "selection",
  },
  files: ["sample.test.ts"],
};

test("shadow comparisons bind the current plan, actual reports and distinct attempts", async () => {
  const root = await mkdtemp(join(tmpdir(), "hybrid-test-"));
  const first = join(root, "local");
  const second = join(root, "reference");
  const save = async (dir: string, start: number, override: object = {}, name = "one", skip = false) => {
    const counts = `tests="1" failures="0" skipped="${skip ? 1 : 0}"`;
    const xml = `<testsuites name="bun test" ${counts}><testsuite name="sample.test.ts" file="sample.test.ts" ${counts}><testcase name="${name}" file="sample.test.ts" line="1">${skip ? "<skipped/>" : ""}</testcase></testsuite></testsuites>`;
    const result = {
      ...summarizeUnitReport(xml, target.files),
      xmlDigest: new Bun.CryptoHasher("sha256").update(xml).digest("hex"),
    };
    await Bun.write(join(dir, "unit.xml"), xml);
    await Bun.write(
      join(dir, "receipt.json"),
      JSON.stringify({ ...target, started: start, elapsedMs: 12, exitCode: 0, result, ...override }),
    );
  };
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
        { source: { ...target.inputs.source, parents: ["head", "base"] } },
        { source: { ...target.inputs.source, tree: "other" } },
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
    await expect(compare()).rejects.toThrow("case mismatch");
    await save(second, 2, {}, "one", true);
    await expect(compare()).rejects.toThrow("case mismatch");
    await save(first, 1, {}, "one", true);
    await expect(compare()).rejects.toThrow("skipped");
    await save(first, 1);
    await save(second, 2);
    await rm(join(second, "receipt.json"));
    await expect(compare()).rejects.toThrow("missing reference provenance");
    await rm(join(first, "unit.xml"));
    await expect(compare()).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
