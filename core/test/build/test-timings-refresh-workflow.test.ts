import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { renderTestTimingsRefreshWorkflow } from "../../../scripts/build-test-timings-refresh-workflow.ts";
import { TEST_TIMINGS_FILE } from "../../../scripts/test-timing-data.ts";
import { createMaintenanceFixture } from "./support/maintenance-workflow-harness.ts";
import {
  baseline,
  branch,
  inventory,
  json,
  seedBaseline,
  seedMeasurements,
  seedRollingBranch,
} from "./support/timing-proposal-repository.ts";

const remoteBranch = `origin/${branch}`;
const yaml = renderTestTimingsRefreshWorkflow();

test("ships a separately scheduled timing refresh workflow rendered by codegen", async () => {
  const committed = await Bun.file(
    resolve(import.meta.dirname, "../../../.github/workflows/test-timings-refresh.yml"),
  ).text();
  expect(committed).toBe(yaml);
});

describe.skipIf(process.platform === "win32")("timing refresh proposal", () => {
  test("creates a one-file PR containing selective timing updates and source provenance", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
    await seedBaseline(fixture);
    const revision = await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await fixture.git("diff", "--name-only", "main", remoteBranch)).toBe(TEST_TIMINGS_FILE);
    expect(JSON.parse(await fixture.git("show", `${remoteBranch}:${TEST_TIMINGS_FILE}`))).toEqual({
      version: 1,
      revision,
      files: { ...inventory, "scripts/absolute.test.ts": 50, "scripts/relative.test.ts": 20_000 },
    });
    expect(await fixture.prBody()).toContain("https://example.invalid/fixture/repository/actions/runs/1234");
    expect(await fixture.prBody()).toContain(revision);
    expect(await fixture.commands()).toContain(`gh pr create --base main --head ${branch}`);
    expect(await fixture.commands()).not.toContain("gh workflow run");
  });

  test("reconciles a baseline conflict using current main, then updates the pending PR in place", async () => {
    await using fixture = await createMaintenanceFixture({
      domain: "tomcat",
      existingPr: true,
      existingPrBody:
        "Keep these review notes.\n\n<!-- maintenance-report:start -->\nOld source\n<!-- maintenance-report:end -->",
    });
    await seedBaseline(fixture);
    const pending = await seedRollingBranch(fixture, true);
    const revision = await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await fixture.git("merge-base", pending, remoteBranch)).toBe(pending);
    expect(await fixture.git("merge-base", "main", remoteBranch)).toBe(revision);
    expect(await fixture.git("diff", "--name-only", "main", remoteBranch)).toBe(TEST_TIMINGS_FILE);
    expect(JSON.parse(await fixture.git("show", `${remoteBranch}:${TEST_TIMINGS_FILE}`))).toEqual({
      version: 1,
      revision,
      files: { ...inventory, "scripts/absolute.test.ts": 50, "scripts/slower.test.ts": 1_500 },
    });
    expect(await fixture.prBody()).toStartWith("Keep these review notes.");
    expect(await fixture.commands()).toContain("gh pr edit 71");
    expect(await fixture.commands()).not.toContain("gh pr create");
  });

  test.each([
    [{ run: "stale" }, "not current main"],
    [{ run: "none" }, "No successful main push CI run"],
    [{ run: "manual" }, "Invalid successful main CI run metadata"],
    [{ run: "failed" }, "Invalid successful main CI run metadata"],
    [{ damage: "missing-artifact", ghFailure: "run download" }, "Missing shard artifact unit-test-timings-1"],
    [{ damage: "expired-artifact", ghFailure: "run download" }, "Expired shard artifact unit-test-timings-1"],
    [{ damage: "missing-document" }, "Missing timing document"],
    [{ damage: "invalid-timing" }, "Invalid timing data"],
    [{ damage: "incomplete" }, "cover 5 of 6 current unit test files"],
    [{ damage: "extra" }, "outside the current unit inventory"],
    [{ damage: "duplicate" }, "More than one shard measured"],
    [{ damage: "empty" }, "has no timings"],
    [{ damage: "mismatched-sha" }, "does not describe revision"],
  ] as const)(
    "does not re-publish pending timings for unfit measurements %j",
    async (measurement, reason) => {
      await using fixture = await createMaintenanceFixture({ domain: "tomcat", existingPr: true });
      await seedBaseline(fixture);
      const pending = await seedRollingBranch(fixture, true);
      await seedMeasurements(fixture, measurement);

      const result = await fixture.proposal(yaml);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(reason);
      expect(result.stdout).toContain("::notice::");
      expect(await fixture.git("rev-parse", remoteBranch)).toBe(pending);
      expect(await fixture.commands()).not.toContain("gh pr");
    },
  );

  test.each(["run list", "api --paginate", "run download"] as const)(
    "fails the refresh when GitHub CLI %s fails",
    async (ghFailure) => {
      await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
      await seedBaseline(fixture);
      await seedMeasurements(fixture, { ghFailure });

      const result = await fixture.proposal(yaml);

      expect(result.exitCode, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("Server Error (HTTP 502)");
      expect(result.stdout).not.toContain("No proposal:");
      expect(await fixture.commands()).not.toContain("gh pr");
    },
  );

  test("does not publish an otherwise complete measurement when only noise differs", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
    await seedBaseline(fixture);
    const { "scripts/deleted.test.ts": _, ...current } = baseline;
    await Bun.write(
      join(fixture.work, TEST_TIMINGS_FILE),
      json({
        version: 1,
        files: { ...current, "scripts/new.test.ts": 20 },
      }),
    );
    await fixture.git("commit", "-am", "synchronize baseline inventory");
    await fixture.git("push", "origin", "main");
    await seedMeasurements(fixture, {
      files: { ...inventory, "scripts/slower.test.ts": 1_249, "scripts/faster.test.ts": 1_000 },
    });

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("below the noise threshold");
    expect(await fixture.git("ls-remote", "--heads", "origin", branch)).toBe("");
    expect(await fixture.commands()).not.toContain("gh pr");
  });

  test("refuses to publish unrelated branch changes through the timing PR", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat", existingPr: true });
    await seedBaseline(fixture);
    await seedRollingBranch(fixture, false);
    await fixture.git("checkout", branch);
    await Bun.write(join(fixture.work, "unrelated.txt"), "keep this change off the timing PR\n");
    await fixture.git("commit", "-am", "maintainer changes outside timings");
    const pending = await fixture.git("rev-parse", "HEAD");
    await fixture.git("push", "origin", branch);
    await fixture.git("checkout", "main");
    await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).toContain("outside the owned paths");
    expect(await fixture.git("rev-parse", remoteBranch)).toBe(pending);
    expect(await fixture.commands()).not.toContain("gh pr");
  });
});
