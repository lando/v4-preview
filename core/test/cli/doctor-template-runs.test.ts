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
    const restoredDestination = join(root, "restored-project");
    const restoredJournal = join(runRoot, appIdentityKey("owner", restoredDestination), "journal.json");
    const corrupt = join(runRoot, "f".repeat(64), "journal.json");
    const plannedRun = {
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
    };
    const planned = JSON.stringify({ version: 1, data: plannedRun });
    const recordedPaths = ["private-skipped-path"];
    const restored = JSON.stringify({
      version: 1,
      data: {
        ...plannedRun,
        runId: crypto.randomUUID(),
        revision: 4,
        destination: restoredDestination,
        initial: { ref: "checkpoint", modes: {}, emptyDirectories: [] },
        state: {
          phase: "failed-restored",
          failure: { stepIndex: 0, reason: "step" },
          receipt: { notRestored: recordedPaths },
        },
        notRestored: recordedPaths,
      },
    });
    const bad = '{"version":1,"data":{"arbitrary":"private-corrupt-value"}}';
    for (const [file, content] of [
      [pending, planned],
      [restoredJournal, restored],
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
    expect(report.summary).toMatchObject({ passed: 1, warned: 3, failed: 0 });
    expect(report.checks.map((check) => check.section)).toEqual([
      "global-config",
      "template-runs",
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
          initialCheckpoint: "absent",
        },
        solutions: [expect.objectContaining({ kind: "manual" })],
      }),
    );
    expect(report.checks).toContainEqual(
      expect.objectContaining({ name: "template-run-journal", status: "warn" }),
    );
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        name: "template-run",
        subject: restoredDestination,
        context: expect.objectContaining({
          phase: "failed-restored",
          initialCheckpoint: "recorded",
          recordedNotRestoredPaths: "1",
        }),
      }),
    );
    for (const output of [
      JSON.stringify(report),
      renderDoctorReport(report),
      renderDoctorReportAsNdjson(report),
    ]) {
      expect(output).not.toContain(token);
      expect(output).not.toContain("private-step-name");
      expect(output).not.toContain("private-skipped-path");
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
    expect(await readFile(restoredJournal, "utf8")).toBe(restored);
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

test("selected template-runs reports unreadable and newer-version template-consents without modifying the file", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lando-doctor-template-consents-"));
  try {
    const root = await realpath(temp);
    const token = "private-consent-test-token-42c49c271421";
    const data = join(root, token, "data");
    const conf = join(root, token, "conf");
    const consentFile = join(conf, "template-consents.json");
    await mkdir(conf, { recursive: true });
    const env = { LANDO_USER_DATA_ROOT: data, LANDO_USER_CONF_ROOT: conf, TEST_ACCESS_TOKEN: token };
    const factory = RuntimeLayerFactory.of({
      make: () => {
        throw new Error("provider runtime must remain lazy");
      },
      makeProviderInventory: () => {
        throw new Error("provider inventory must remain lazy");
      },
    });
    for (const [payload, reason] of [
      ['{"version":2,"data":"private-corrupt-consent"}', "decode"],
      ['{"version":99,"writtenBy":"9.9.9","data":[]}', "newer-version"],
    ] as const) {
      await writeFile(consentFile, payload);
      const report = await Effect.runPromise(
        resilientDoctorReport({ env, sections: ["template-runs"], fix: true }).pipe(
          Effect.provideService(RuntimeLayerFactory, factory),
          Effect.provideService(GlobalConfigSources, { env, sources: { user: false, env: true } }),
        ),
      );
      const consentCheck = report.checks.find((check) => check.name === "template-consents");
      expect(consentCheck).toMatchObject({
        id: "template-runs/template-consents",
        section: "template-runs",
        name: "template-consents",
        status: "warn",
        recovery: "manual",
        context: {
          path: consentFile.replace(token, "[redacted]"),
          reason,
        },
        solutions: [{ kind: "manual" }],
      });
      expect(consentCheck?.subject).toBeUndefined();
      const rendered = [
        JSON.stringify(report),
        renderDoctorReport(report),
        renderDoctorReportAsNdjson(report),
      ];
      for (const output of rendered) {
        expect(output).not.toContain(token);
        expect(output).not.toContain("private-corrupt-consent");
      }
      expect(await readFile(consentFile, "utf8")).toBe(payload);
    }

    // A v1 file is discarded on read: no warning, no rewrite, including with --fix.
    const legacy =
      '{"version":1,"writtenBy":"0.0.0","data":[{"id":"a","locator":"https://example.test/demo","revision":"1","destination":"/demo","runnableDigest":"b"}]}';
    await writeFile(consentFile, legacy);
    const ignored = await Effect.runPromise(
      resilientDoctorReport({ env, sections: ["template-runs"], fix: true }).pipe(
        Effect.provideService(RuntimeLayerFactory, factory),
        Effect.provideService(GlobalConfigSources, { env, sources: { user: false, env: true } }),
      ),
    );
    expect(ignored.checks.some((check) => check.name === "template-consents")).toBe(false);
    expect(ignored.summary).toMatchObject({ warned: 0, failed: 0 });
    expect(await readFile(consentFile, "utf8")).toBe(legacy);
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});
