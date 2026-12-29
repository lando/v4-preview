import { expect, test } from "bun:test";
import type { AppsGcReport } from "@lando/engine/operations/apps-gc";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { appsGcQuestion } from "../../src/cli/command-specs/apps";
import { buildAppsGcDocument, renderPlainAppsGcReport } from "../../src/cli/commands/apps-gc";

const root = AbsolutePath.make("/missing/shop");
const approvalFor = (marker: string) => {
  const approval = `v1:${marker.repeat(32)}`;
  return { approval, approveCommand: `lando apps:gc --prune --approve ${approval}` };
};
const journalOnly: AppsGcReport = {
  prune: false,
  candidates: [
    {
      root,
      apps: [AppId.make("shop")],
      providers: [],
      appliedState: false,
      runtimeObserved: true,
      fileSyncCopiesRemovable: true,
      services: [],
      dataVolumes: [],
      cacheVolumes: [],
      journals: [],
      ownershipMembers: [],
      workerState: false,
      appCaches: false,
      dataIdentity: false,
      recovery: {
        checkpoints: [],
        pendingRemovals: [],
        snapshots: [],
        ...approvalFor("a"),
      },
    },
  ],
  scans: [],
  roots: [],
  completedJournalsRemoved: 0,
  unreadableJournals: [],
  unreadableRecords: [],
  unattributableRecords: 0,
  orphanedDataRoots: [],
  orphanScans: [],
  orphans: [],
  runtimeStorage: [],
  runtimeStorageScans: [],
  runtimeStorageOutcomes: [],
  unmatchedApprovals: [],
};

test("a backup-only candidate leaves unrelated approval commands in the next steps", () => {
  const provider = ProviderId.make("lando");
  const engine = { fingerprint: "fp", endpoint: "/run/podman.sock" };
  const orphan = approvalFor("b");
  const storage = approvalFor("c");
  const document = buildAppsGcDocument({
    ...journalOnly,
    orphanedDataRoots: [
      {
        provider,
        engine,
        dataRoot: "/missing/data",
        containers: [],
        networks: [{ id: "n", name: "network" }],
        ...orphan,
      },
    ],
    runtimeStorage: [
      {
        provider,
        engine,
        items: [{ kind: "anonymous-volume", id: "anon", name: "anon" }],
        reportOnlyVolumes: [],
        ...storage,
      },
    ],
  });
  expect(document.nextSteps).toEqual([orphan.approveCommand, storage.approveCommand]);
});

test("the purge question identifies the same cleanup journal as the listing when no backups remain", () => {
  const question = appsGcQuestion(journalOnly, { purgeSnapshots: true });
  expect(question?.message).toMatch(/\bDelete .*journal\b/iu);
  expect(renderPlainAppsGcReport(journalOnly)).toMatch(/\bjournal\b/iu);
});
