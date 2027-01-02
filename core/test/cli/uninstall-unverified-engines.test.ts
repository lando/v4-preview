import { expect, test } from "bun:test";
import type { UninstallResult } from "@lando/engine/operations/uninstall";
import { AbsolutePath } from "@lando/sdk/schema";
import { formatUninstallResult } from "../../src/cli/commands/uninstall.ts";

const endpoint = "unix:///mnt/wsl/lando4-dev-podman/podman.sock";
const siteRoot = AbsolutePath.make("/roots/lando_user_data_root/global");
const claims = [
  {
    id: "8b850293266d",
    engine: `${"8b850293266d"}${"f".repeat(52)}`,
    endpoint,
    kind: "applied-plan" as const,
    appRoots: [siteRoot],
    resources: 2,
  },
  {
    id: "8b850293266d",
    engine: `${"8b850293266d"}${"f".repeat(52)}`,
    endpoint,
    kind: "inventory" as const,
    appRoots: [siteRoot],
    resources: 2,
  },
];

const step = {
  id: "running-apps",
  label: "running Lando apps and provider resources",
  target: "1 app: global",
  destructive: true,
  status: "owned" as const,
  detail: "no engine answered",
};

const result = (overrides: Partial<UninstallResult>): UninstallResult =>
  ({
    dryRun: false,
    refused: false,
    mode: "purge",
    failed: false,
    steps: [step],
    ...overrides,
  }) as UninstallResult;

test("a dry run lists one line per unverified engine and the command that waives it", () => {
  const text = formatUninstallResult(result({ dryRun: true, unverifiedEngines: claims }));
  const engineLines = text.split("\n").filter((line) => line.includes("8b850293266d"));
  // Two claims, one engine: one line, naming what it holds and where.
  expect(engineLines).toHaveLength(2);
  expect(text).toContain(`engine 8b850293266d at ${endpoint} (2 recorded resources for ${siteRoot}`);
  expect(text).toContain("applied plan and ownership inventory");
  expect(text).toContain("lando uninstall --purge --yes --forget-engine 8b850293266d");
});

test("a failed purge names the same engine once, with a command that works", () => {
  const text = formatUninstallResult(
    result({
      failed: true,
      reportPath: "/roots/uninstall/report.json",
      unverifiedEngines: claims,
      steps: [
        {
          ...step,
          outcome: "failed",
          error:
            "Incomplete provider cleanup. Kept: Purge cannot verify 1 recorded podman engine: engine 8b850293266d at unix:///a.sock (2 recorded resources for /roots/global: applied plan and ownership inventory) cannot be verified from here. Reconnect to unix:///a.sock and retry, or run `lando uninstall --purge --yes --forget-engine 8b850293266d` to forget those records; Lando then removes nothing from that engine.",
        },
      ],
    }),
  );
  expect(text).not.toContain("..");
  expect(text).toContain("--forget-engine 8b850293266d");
  expect(text).toContain("--purge --yes --forget-engine");
  expect(text.split("\n").filter((line) => line.startsWith("- engine "))).toHaveLength(1);
});

/**
 * One root can be recorded by both an applied plan and an inventory describing the same physical
 * resources; another root adds its own. The rendered total is the largest claim per root, summed.
 */
test("an engine's rendered total counts each root once when one root has both claim kinds", () => {
  const appRoot = AbsolutePath.make("/roots/eplive-app");
  const engine = { id: "8b850293266d", engine: `8b850293266d${"f".repeat(52)}`, endpoint };
  const twoRoots = [
    { ...engine, kind: "applied-plan" as const, appRoots: [siteRoot], resources: 2 },
    { ...engine, kind: "inventory" as const, appRoots: [appRoot], resources: 1 },
    { ...engine, kind: "inventory" as const, appRoots: [siteRoot], resources: 2 },
  ];

  const text = formatUninstallResult(result({ dryRun: true, unverifiedEngines: twoRoots }));
  expect(text).toContain(`(3 recorded resources for ${siteRoot}, ${appRoot}:`);
  expect(text).not.toContain("4 recorded resources");
  // JSON keeps one claim per record, so an agent can still see each kind's own count.
  expect(twoRoots.map((claim) => [claim.kind, claim.resources, claim.appRoots])).toEqual([
    ["applied-plan", 2, [siteRoot]],
    ["inventory", 1, [appRoot]],
    ["inventory", 2, [siteRoot]],
  ]);
});

test("both rerun commands keep every requested undo alongside the engine waiver", () => {
  const refused = formatUninstallResult(result({ refused: true, unverifiedEngines: claims, steps: [step] }), [
    "ca-mkcert:trust-browsers",
    "ca-mkcert:trust-system-store",
  ]);
  const commands = [...refused.matchAll(/`(lando uninstall [^`]+)`/gu)].map(([, command]) => command);
  const expected =
    "lando uninstall --purge --yes --forget-engine 8b850293266d --undo ca-mkcert:trust-browsers --undo ca-mkcert:trust-system-store";
  expect(commands).toEqual([expected, expected]);
  expect(refused).not.toMatch(/lando uninstall --yes\b/u);

  const keeping = formatUninstallResult(result({ refused: true, mode: "keep-data", steps: [step] }));
  expect(keeping).toContain("lando uninstall --keep-data --yes");
  expect(keeping).not.toContain("--forget-engine");
});
