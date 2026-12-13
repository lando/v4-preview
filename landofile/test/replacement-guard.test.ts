import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFileTransactionError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { validateLandofileReplacement } from "../src/service.ts";
import { snapshotBoundaryWithReadiness } from "./snapshot-boundary-fixture.ts";
import { makeTestLandofilePorts } from "./support.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-candidate-guard-"));
  await writeFile(join(root, ".lando.yml"), "name: original\n");
  await writeFile(join(root, ".lando.local.yml"), "services: {}\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

test.each([false, true])("validates a replacement without recovering (readable=%s)", async (readable) => {
  // Given
  const targetFile = join(root, ".lando.yml");
  const failure = new ManagedFileTransactionError({
    reason: "pending-transaction",
    phase: "inspect",
    path: root,
    cause: "invariant",
    pending: [".lando.yml"],
    remediation: "Recover the transaction with an ordinary load.",
  });
  const snapshotBoundary = snapshotBoundaryWithReadiness({
    ensureConsistent: () => Effect.die("Candidate reads must not recover or clean up"),
    assertReadable: () => (readable ? Effect.void : Effect.fail(failure)),
  });

  // When
  const result = await Effect.runPromise(
    validateLandofileReplacement(
      { appRoot: root, targetFile, content: "name: candidate\n" },
      { ports: makeTestLandofilePorts(root), templates: { modules: [] }, snapshotBoundary },
    ).pipe(Effect.result),
  );

  // Then
  if (readable) expect(Result.isSuccess(result) && result.success.document.name).toBe("candidate");
  else
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "ManagedFileTransactionError",
      reason: "pending-transaction",
      path: root,
      pending: [".lando.yml"],
    });
  expect(await Bun.file(targetFile).text()).toBe("name: original\n");
});
