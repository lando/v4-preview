import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFileTransactionError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { snapshotBoundaryWithReadiness } from "./snapshot-boundary-fixture.ts";
import { makeTestLandofilePorts } from "./support.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-lint-readiness-"));
  await writeFile(join(root, ".lando.yml"), "name: inspect\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

test.each(["pending-transaction", "conflict", "readable"] as const)(
  "reports %s snapshot readiness without recovery",
  async (readiness) => {
    // Given: the boundary decides whether lint can read the snapshot.
    const failure =
      readiness === "readable"
        ? undefined
        : new ManagedFileTransactionError({
            reason: readiness,
            phase: "inspect",
            path: root,
            cause: "invariant",
            remediation: "Retry after the transaction finishes.",
          });
    const snapshotBoundary = snapshotBoundaryWithReadiness({
      assertReadable: () => (failure === undefined ? Effect.void : Effect.fail(failure)),
      ensureConsistent: () => Effect.die("Lint must not recover or clean up"),
    });

    // When
    const snapshot = await Effect.runPromise(
      lintLandofileSnapshot(
        { cwd: root },
        { templates: { modules: [] }, ports: makeTestLandofilePorts(root), snapshotBoundary },
      ),
    );

    // Then: snapshot refusals are lint findings, not request failures.
    expect(snapshot.result.valid).toBe(readiness === "readable");
    expect(snapshot.result.violations).toEqual(
      failure === undefined
        ? []
        : [
            expect.objectContaining({
              rule: "landofile.load",
              reason: "ManagedFileTransactionError",
              severity: "error",
              suggestion: failure.remediation,
            }),
          ],
    );
  },
);
