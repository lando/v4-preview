import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import { GlobalConfigSources } from "@lando/engine/services/config";
import { Effect } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";
import { renderDoctorReport } from "../../src/cli/commands/doctor-render-text";
import { collectDoctorReport } from "../../src/cli/commands/doctor-report";
import { doctorSections } from "../../src/cli/commands/doctor-sections";
import { renderDoctorReportAsNdjson } from "./doctor-report-fixture";

test("default doctor does not invoke the template approval check", async () => {
  const options = {};
  const table = doctorSections({ options, sourceEnv: {}, budgetMs: 1000, redact: (value) => value });
  const producer = table.find((section) => section.id === "template-consents");
  expect(producer?.requires).toBe("config");
  if (producer?.when === undefined) throw new Error("missing explicit template-consents condition");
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

test("selected template-consents reports unreadable and newer-version files without a runtime or a rewrite", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lando-doctor-template-consents-"));
  try {
    const root = await realpath(temp);
    const token = "private-consent-test-token-42c49c271421";
    const data = join(root, token, "data");
    const conf = join(root, token, "conf");
    const consentFile = join(conf, "template-consents.json");
    await mkdir(conf, { recursive: true });
    const env = { LANDO_USER_DATA_ROOT: data, LANDO_USER_CONF_ROOT: conf, TEST_ACCESS_TOKEN: token };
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
    for (const [payload, reason] of [
      ['{"version":2,"data":"private-corrupt-consent"}', "decode"],
      ['{"version":99,"writtenBy":"9.9.9","data":[]}', "newer-version"],
    ] as const) {
      await writeFile(consentFile, payload);
      const report = await Effect.runPromise(
        resilientDoctorReport({ env, sections: ["template-consents"], fix: true }).pipe(
          Effect.provideService(RuntimeLayerFactory, factory),
          Effect.provideService(GlobalConfigSources, { env, sources: { user: false, env: true } }),
        ),
      );
      expect(report.skipped).toEqual([]);
      expect(report.summary).toMatchObject({ passed: 1, warned: 1, failed: 0 });
      expect(report.checks.map((check) => check.section)).toEqual(["global-config", "template-consents"]);
      const consentCheck = report.checks.find((check) => check.name === "template-consents");
      expect(consentCheck).toMatchObject({
        id: "template-consents/template-consents",
        section: "template-consents",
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
      resilientDoctorReport({ env, sections: ["template-consents"], fix: true }).pipe(
        Effect.provideService(RuntimeLayerFactory, factory),
        Effect.provideService(GlobalConfigSources, { env, sources: { user: false, env: true } }),
      ),
    );
    expect(ignored.checks.find((check) => check.name === "template-consents")).toMatchObject({
      section: "template-consents",
      status: "pass",
    });
    expect(ignored.summary).toMatchObject({ warned: 0, failed: 0 });
    expect(await readFile(consentFile, "utf8")).toBe(legacy);

    const invalid = await Effect.runPromise(
      resilientDoctorReport({ env, sections: ["template-consents"], fix: true }).pipe(
        Effect.provideService(RuntimeLayerFactory, factory),
        Effect.provideService(GlobalConfigSources, {
          env,
          sources: { user: false, env: true },
          host: { router: { httpPort: 99999 } },
        }),
      ),
    );
    expect(invalid.checks.map((check) => [check.section, check.status])).toEqual([["global-config", "fail"]]);
    expect(invalid.skipped).toMatchObject([{ section: "template-consents" }]);
    expect(attempts).toEqual([]);
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});
