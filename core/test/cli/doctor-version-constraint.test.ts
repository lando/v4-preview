import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { Effect } from "effect";
import { appConfigFindings, appConfigForReport } from "../../src/cli/commands/doctor-app-config";
import { appVersionConstraintsForReport } from "../../src/cli/commands/doctor-version-constraint";
import { withCwd } from "../_support/temp-cwd.ts";

test("an unloadable Landofile skips the version check and lists each problem as an app-config check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-doctor-version-invalid-"));
  try {
    await writeFile(
      join(dir, ".lando.yml"),
      "name: doctor-app\nservices:\n  web:\n    init: maybe\n    environment:\n      API_TOKEN: null\n",
    );
    const [versions, appConfig] = await withCwd(dir, () =>
      Promise.all([
        Effect.runPromise(appVersionConstraintsForReport()),
        Effect.runPromise(appConfigForReport().pipe(Effect.provide(PluginRegistryLayer.layer))),
      ]),
    );
    expect(versions?.skipped?.[0]?.reason).toMatch(
      /not evaluated: .*\(2 issues\)\. The app-config checks list each problem\.$/,
    );
    const findings = appConfigFindings(appConfig);
    expect(findings.map((finding) => finding.context.location)).toEqual(
      expect.arrayContaining(["services.web.init", "services.web.environment.API_TOKEN"]),
    );
    const secretNamed = findings.find(
      (finding) => finding.context.location === "services.web.environment.API_TOKEN",
    );
    expect(secretNamed?.context.message).toContain("supply a concrete value");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
