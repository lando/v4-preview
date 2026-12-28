import { DATABASE_FAMILY_ENV_KEYS } from "@lando/sdk/database-creds";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { CatalogResolution } from "./catalog.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import type { ServiceLoweringContext } from "./lowering-contract.ts";
import { list } from "./lowering-report.ts";
import { needsReviewServiceKey, rewrittenServiceKey } from "./service-diagnostics.ts";

export const narrowedVersionNote = (id: string, from: string, to: string) => ({
  message: `Lando 4 ships ${id} ${to}, so ${id}:${from} became ${id}:${to}, which tracks the newest ${to}.x release.`,
  remediation: `Check that the app works on ${id} ${to}.x.`,
});

export const catalogVersionDiagnostics = (
  { id, version, versionChange, v4Type }: Extract<CatalogResolution, { _tag: "resolved" }>,
  ctx: ServiceLoweringContext,
): readonly ConfigTranslateDiagnostic[] => {
  if (versionChange === undefined) return [];
  const { kind, from } = versionChange;
  const relative = ["type"];
  switch (kind) {
    case "changed":
      if (version !== undefined)
        ctx.recordVersionChange?.({ id, from, to: version, setting: `services.${ctx.serviceName}.type` });
      return [];
    case "narrowed":
      return version === undefined
        ? []
        : [needsReviewServiceKey({ ctx, relative, ...narrowedVersionNote(id, from, version) })];
    case "pinned":
      return [
        rewrittenServiceKey({
          ctx,
          relative,
          message: `No ${id} version was set, so Lando 3 used ${id} ${from}; pinned ${v4Type} to keep it.`,
          remediation: "Change the version on purpose if the app should move to a newer release.",
        }),
      ];
    case "removed":
      return [
        rewrittenServiceKey({
          ctx,
          relative,
          message: `Lando 4 publishes no versions for ${id}, so ${id}:${from} became ${id}.`,
          remediation: `Check that the app works with the image provided by ${id}.`,
        }),
      ];
    default:
      return kind satisfies never;
  }
};

export interface VersionChange {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly setting: string;
  readonly notOffered?: boolean;
  readonly phpUpgrade?: string | undefined;
}

export type LocatedVersionChange = VersionChange &
  Pick<ConfigTranslateDiagnostic, "sourceId" | "keyPath" | "span">;

const NAMES: Readonly<Record<string, string>> = {
  mysql: "MySQL",
  mariadb: "MariaDB",
  postgres: "PostgreSQL",
  mongodb: "MongoDB",
  dotnet: ".NET",
  mssql: "SQL Server",
  node: "Node.js",
  php: "PHP",
};
const nameOf = (id: string): string => NAMES[id] ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/** One note for every version the app runs in Lando 4 that it did not run in Lando 3. */
export const versionNote = (
  changes: readonly LocatedVersionChange[],
  facts: Lando3TranslatorPorts["serviceFacts"],
): readonly ConfigTranslateDiagnostic[] => {
  const [first] = changes;
  if (first === undefined) return [];
  const missing = changes.find(({ notOffered }) => notOffered)?.id;
  const moves = changes.map(({ id, from, to }) => {
    const lts = facts[id]?.lts;
    return `${nameOf(id)} ${from || "(unspecified)"} to ${to === "lts" && lts !== undefined ? `${lts} (lts)` : to}`;
  });
  const needs = changes.flatMap(({ id, from, to, phpUpgrade }) => {
    if (id !== "php" || !to.startsWith("8.")) return [];
    if (to === "8.1" && phpUpgrade !== undefined) return [phpUpgrade];
    return /^[57](?:\D|$)/u.test(from) ? [`Check that the app supports PHP ${to}.`] : [];
  });
  return [
    {
      kind: "needs-review",
      sourceId: first.sourceId,
      keyPath: first.keyPath,
      ...(first.span === undefined ? {} : { span: first.span }),
      message: `Lando 4 doesn't have every version this app ran in Lando 3, so these change: ${list([...new Set(moves)], "and")}.`,
      remediation: [
        ...new Set(needs),
        ...(changes.some(({ id }) => Object.hasOwn(DATABASE_FAMILY_ENV_KEYS, id))
          ? ["Export the database with Lando 3 before you start this app in Lando 4."]
          : []),
        ...(missing === undefined
          ? []
          : [
              `The recipe's database option doesn't offer ${nameOf(missing)}, so services.database.type sets it.`,
            ]),
        `To use a different version, change ${list([...new Set(changes.map(({ setting }) => setting))], "or")}.`,
      ].join(" "),
    },
  ];
};
