import type { HostUninstallInput, PluginStateStore } from "@lando/sdk/plugins";
import { HostChangeId, type HostUninstallOutcome, type HostUninstallStep } from "@lando/sdk/schema";
import type { HostChangeStepRunner } from "@lando/sdk/services";
import { Effect } from "effect";

import { type BrowserTrustRecord, openBrowserTrust } from "./browser-trust-record.ts";
import type { HostEnv } from "./homebrew-trust.ts";
import { parseCertificate } from "./host-trust.ts";
import { type NssDatabase, inventoryNssDatabases } from "./nss-databases.ts";
import { type NssStore, inspectNssStore, nssDisplayText } from "./nss-store.ts";
import { nssPackage } from "./nss-tool-change.ts";
import { runCommand } from "./uninstall-command.ts";
import {
  inspectRecordedNssRemoval,
  manualNssRemoval,
  removalFailure,
  standaloneNssDatabase,
} from "./uninstall-nss-entry.ts";

export const BROWSER_UNDO_STEP = "trust-browsers";
const BROWSER_UNDO_ID = HostChangeId.make(`ca-mkcert:${BROWSER_UNDO_STEP}`);
const CLEAN = "No browser trust recorded by Lando remains.";
const BAD_RECORD = "Lando could not read its browser trust record.";
const RETRY = `Fix the problem and rerun with \`--purge --undo ${BROWSER_UNDO_ID}\`, or leave that undo out to uninstall without removing browser trust.`;

type Host = { readonly env: HostEnv; readonly exists: (path: string) => boolean };
type PendingTarget = Pick<BrowserTrustRecord["additions"][number], "directory" | "root"> & {
  readonly browser: string;
} & (
    | { readonly kind: "blocked"; readonly diagnostic: string }
    | { readonly kind: "removable"; readonly database: NssDatabase; readonly command: string }
  );

const readRecord = (stateStore: PluginStateStore) =>
  openBrowserTrust(stateStore).pipe(
    Effect.flatMap((bucket) => bucket.get),
    Effect.result,
  );

const browserName = ({ name }: NssDatabase) =>
  name === "Chrome and Chromium-based browsers" ? "Chrome/Chromium" : nssDisplayText(name);

const browserList = (names: readonly string[]) => new Intl.ListFormat("en").format([...new Set(names)]);
const failuresText = (issues: readonly string[]) => [...new Set(issues)].join(" ");

const browserStep = (fields: Pick<HostUninstallStep, "status" | "detail" | "change">): HostUninstallStep => ({
  id: BROWSER_UNDO_STEP,
  label: "local CA in browsers",
  target: "browser certificate databases",
  destructive: true,
  preserveOnKeepData: true,
  ...fields,
});

const missingTool = ({ env, exists }: Host): string | undefined => {
  if (Bun.which("certutil", { PATH: env.PATH ?? "" }) !== null) return undefined;
  const pkg = nssPackage(exists)?.name;
  const install = pkg === undefined ? "install it with your package manager" : `install the ${pkg} package`;
  return `The browser certificate tool (certutil) is not installed; ${install}.`;
};

function* pendingTargets(
  additions: BrowserTrustRecord["additions"],
  inventory: {
    readonly databases: readonly NssDatabase[];
    readonly current?: { readonly pem: string; readonly stores: ReadonlyMap<string, NssStore> };
  },
): Generator<PendingTarget> {
  const indexed = new Map(inventory.databases.map((db) => [db.dir, db]));
  for (const { directory, root } of additions) {
    const database = indexed.get(directory) ?? standaloneNssDatabase(directory);
    if ("kind" in database) {
      if (database.kind === "unresolved") {
        const browser = nssDisplayText(directory);
        yield {
          directory,
          root,
          browser,
          kind: "blocked",
          diagnostic: `${browser}: ${database.reason}.`,
        };
      }
      continue;
    }
    const browser = browserName(database);
    const cached = inventory.current?.pem === root ? inventory.current.stores.get(directory) : undefined;
    const row = inspectRecordedNssRemoval(database, root, cached);
    switch (row.kind) {
      case "clean":
      case "user-owned":
        break;
      case "unresolved":
        yield { directory, root, browser, kind: "blocked", diagnostic: `${browser}: ${row.reason}.` };
        break;
      case "removable":
        yield { directory, root, browser, kind: "removable", command: row.command, database };
        break;
      default:
        row satisfies never;
    }
  }
}

export const planNssRemoval = Effect.fnUntraced(function* (
  { platform, stateStore }: HostUninstallInput,
  host: Host,
  pem: string | undefined,
) {
  const recorded = yield* readRecord(stateStore);
  const additions = recorded._tag === "Success" ? (recorded.success?.additions ?? []) : [];
  const inventory =
    pem !== undefined || additions.length > 0
      ? yield* Effect.promise(() => inventoryNssDatabases(host.env, platform))
      : [];
  const current = pem === undefined ? undefined : parseCertificate(pem)?.toString();
  const stores = new Map<string, NssStore>(
    current === undefined
      ? []
      : inventory.map((database) => [database.dir, inspectNssStore(database, current)]),
  );
  const targets = [
    ...pendingTargets(additions, {
      databases: inventory,
      ...(current === undefined ? {} : { current: { pem: current, stores } }),
    }),
  ];
  const manual = inventory.flatMap((database) => {
    const store = stores.get(database.dir);
    if (store === undefined) return [];
    if (targets.some(({ directory, root }) => directory === database.dir && root === current)) return [];
    const advice = manualNssRemoval(database, store);
    return advice === undefined ? [] : [advice];
  });
  if (recorded._tag === "Failure") {
    return {
      manual,
      browserStep: browserStep({
        status: "manual",
        detail: `${BAD_RECORD} Use the commands in the local CA trust step, or remove the CA in your browser's certificate settings.`,
      }),
    };
  }

  const removable = targets.filter((target) => target.kind === "removable");
  const steps = removable.map(({ browser, command }, index) => ({
    id: `remove-${index + 1}`,
    summary: `Remove the local CA from ${browser}`,
    argv: ["/bin/sh", "-ec", command] as const,
    privileged: false,
    when: "always" as const,
    timeoutMs: 10_000,
  }));
  const [first, ...rest] = steps;
  const summary = `Remove the local CA from ${browserList(removable.map(({ browser }) => browser))}`;
  const missing = first === undefined ? undefined : missingTool(host);
  const issues = failuresText([
    ...(missing === undefined ? [] : [missing]),
    ...targets.flatMap((target) => (target.kind === "blocked" ? [target.diagnostic] : [])),
  ]);
  const detail = [
    ...(first === undefined ? [] : [`${summary}.`]),
    ...(issues === "" ? [] : [`Browser trust removal is blocked: ${issues}`]),
  ].join(" ");
  return {
    manual,
    browserStep: browserStep({
      status: detail === "" ? "skipped" : "owned",
      detail: detail === "" ? CLEAN : detail,
      ...(first === undefined
        ? {}
        : {
            change: {
              id: BROWSER_UNDO_ID,
              owner: "@lando/ca-mkcert",
              stage: "ca",
              summary,
              reason: "Lando recorded adding these certificates to these browser databases.",
              consent: "separate",
              persistent: true,
              requirement: "recommended",
              steps: [first, ...rest],
              manual: steps.map(({ argv }) => runCommand(argv[2])).join(" "),
              undo: { _tag: "none", detail: "Use `lando setup` to install browser trust again." },
            },
          }),
    }),
  };
});

const failed = (reason: string): HostUninstallOutcome => ({
  outcome: "failed",
  detail: "",
  error: `${reason} ${RETRY}`,
});

export const runBrowserUndo = Effect.fnUntraced(function* (
  {
    step,
    run,
    platform,
    stateStore,
  }: HostUninstallInput & {
    readonly step: HostUninstallStep;
    readonly run?: HostChangeStepRunner;
  },
  host: Host,
): Effect.fn.Return<HostUninstallOutcome> {
  const recorded = yield* readRecord(stateStore);
  if (recorded._tag === "Failure") return failed(BAD_RECORD);
  const inventory = yield* Effect.promise(() => inventoryNssDatabases(host.env, platform));
  const missing = missingTool(host);
  const removed: string[] = [];
  const failures: string[] = [];
  for (const target of pendingTargets(recorded.success?.additions ?? [], { databases: inventory })) {
    if (target.kind === "blocked") {
      failures.push(target.diagnostic);
      continue;
    }
    const { browser, database, root, command } = target;
    if (missing !== undefined) {
      failures.push(missing);
      continue;
    }
    const declared = step.change?.steps.find(({ argv }) => argv[2] === command);
    if (declared === undefined) {
      failures.push(`${browser}: the database changed after the uninstall plan was made.`);
      continue;
    }
    if (run === undefined) {
      failures.push(`${browser}: Lando could not run the browser certificate tool.`);
      continue;
    }
    const ran = yield* Effect.result(run.run(declared.id));
    const after = inspectRecordedNssRemoval(database, root);
    switch (after.kind) {
      case "clean":
        removed.push(browser);
        continue;
      case "user-owned":
        continue;
      case "unresolved":
        failures.push(`${browser}: ${after.reason}.`);
        continue;
      case "removable":
        break;
      default:
        after satisfies never;
    }
    const diagnostic = ran._tag === "Failure" ? ran.failure.message : ran.success.stderr;
    failures.push(`${browser}: ${removalFailure(diagnostic)}.`);
  }
  const detail = removed.length === 0 ? "" : `Removed the local CA from ${browserList(removed)}.`;
  return failures.length === 0
    ? { outcome: "completed", detail: detail || CLEAN }
    : failed(failuresText(detail === "" ? failures : [detail, ...failures]));
});
