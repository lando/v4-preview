import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import { GlobalConfigSources } from "@lando/engine/services/config";
import { appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";
import { renderDoctorReport } from "../../src/cli/commands/doctor-render-text";
import { collectDoctorReport } from "../../src/cli/commands/doctor-report";
import { doctorSections } from "../../src/cli/commands/doctor-sections";
import { renderDoctorReportAsNdjson } from "./doctor-report-fixture";

test("selected template-runs reports manual warnings with --fix and does not bootstrap a runtime", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lando-doctor-template-runs-"));
  try {
    const root = await realpath(temp);
    const token = "private-journal-test-token-20c49c271421";
    const destination = join(root, token, "missing-project");
    const data = join(root, token, "data");
    const runRoot = join(data, "template-runs");
    const pending = join(runRoot, appIdentityKey("owner", destination), "journal.json");
    const corrupt = join(runRoot, "f".repeat(64), "journal.json");
    const planned = JSON.stringify({
      version: 1,
      data: {
        runId: crypto.randomUUID(),
        revision: 0,
        destination,
        inputs: {
          templateDigest: "1".repeat(64),
          planDigest: "2".repeat(64),
          answerDigest: "3".repeat(64),
          mode: "new",
        },
        steps: [{ id: "private-step-name" }],
        state: { phase: "planned" },
        completed: [],
        ownedResources: [],
        notRestored: [],
      },
    });
    const bad = '{"version":1,"data":{"arbitrary":"private-corrupt-value"}}';
    for (const [file, content] of [
      [pending, planned],
      [corrupt, bad],
    ] as const) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, content);
    }
    const before = await readdir(root, { recursive: true });
    const env = { LANDO_USER_DATA_ROOT: data, TEST_ACCESS_TOKEN: token };
    const attempts: string[] = [];
    const factory = RuntimeLayerFactory.of({
      make: () => {
        attempts.push("runtime");
        throw new Error("provider runtime must remain lazy");
      },
      makeProviderInventory: () => {
        attempts.push("inventory");
        throw new Error("provider inventory must remain lazy");
      },
    });
    const report = await Effect.runPromise(
      resilientDoctorReport({ env, sections: ["template-runs"], fix: true }).pipe(
        Effect.provideService(RuntimeLayerFactory, factory),
        Effect.provideService(GlobalConfigSources, { env, sources: { user: false, env: true } }),
      ),
    );
    expect(attempts).toEqual([]);
    expect(report.skipped).toEqual([]);
    expect(report.summary).toMatchObject({ passed: 1, warned: 2, failed: 0 });
    expect(report.checks.map((check) => check.section)).toEqual([
      "global-config",
      "template-runs",
      "template-runs",
    ]);
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        name: "template-run",
        subject: destination.replace(token, "[redacted]"),
        status: "warn",
        recovery: "manual",
        context: {
          phase: "planned",
          journalPath: pending.replace(token, "[redacted]"),
          completedSteps: "0",
          totalSteps: "1",
        },
        solutions: [expect.objectContaining({ kind: "manual" })],
      }),
    );
    expect(report.checks).toContainEqual(
      expect.objectContaining({ name: "template-run-journal", status: "warn" }),
    );
    for (const output of [
      JSON.stringify(report),
      renderDoctorReport(report),
      renderDoctorReportAsNdjson(report),
    ]) {
      expect(output).not.toContain(token);
      expect(output).not.toContain("private-step-name");
      expect(output).not.toContain("private-corrupt-value");
      expect(output).not.toContain("3".repeat(64));
      expect(output).not.toContain("--abort");
    }
    const invalid = await Effect.runPromise(
      resilientDoctorReport({ env, sections: ["template-runs"], fix: true }).pipe(
        Effect.provideService(RuntimeLayerFactory, factory),
        Effect.provideService(GlobalConfigSources, {
          env,
          sources: { user: false, env: true },
          host: { router: { httpPort: 99999 } },
        }),
      ),
    );
    expect(invalid.checks.map((check) => [check.section, check.status])).toEqual([["global-config", "fail"]]);
    expect(invalid.skipped).toMatchObject([{ section: "template-runs" }]);
    expect(attempts).toEqual([]);
    expect(await readFile(pending, "utf8")).toBe(planned);
    expect(await readFile(corrupt, "utf8")).toBe(bad);
    expect((await readdir(root, { recursive: true })).sort()).toEqual(before.sort());
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test("default doctor does not invoke the template inventory producer", async () => {
  const options = {};
  const table = doctorSections({ options, sourceEnv: {}, budgetMs: 1000, redact: (value) => value });
  const producer = table.find((section) => section.id === "template-runs");
  expect(producer?.requires).toBe("config");
  if (producer?.when === undefined) throw new Error("missing explicit template-runs condition");
  let reads = 0;
  const instrumented = {
    id: producer.id,
    when: producer.when,
    // An independent sentinel runs even without config if the selector includes it.
    requires: "none" as const,
    run: Effect.sync(() => {
      reads += 1;
      return { checks: [] };
    }),
  };
  const report = await Effect.runPromise(
    collectDoctorReport({ options, contexts: {}, table: [instrumented] }),
  );
  expect(reads).toBe(0);
  expect(report.checks).toEqual([]);
  expect(report.skipped).toEqual([]);
});
