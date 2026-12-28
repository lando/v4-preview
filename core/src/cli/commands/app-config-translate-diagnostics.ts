import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { UiRow, UiTone } from "@lando/sdk/ui";

type Kind = ConfigTranslateDiagnostic["kind"];
type PhpExtensions = NonNullable<ConfigTranslateDiagnostic["compatibility"]>;
type PhpGroup = {
  readonly review: PhpExtensions;
  readonly locations: Set<string>;
  readonly selectors: Map<string, string | undefined>;
};

const DIAGNOSTIC_GLYPH = {
  generated: "+",
  dropped: "-",
  rewritten: "~",
  unsupported: "!",
  "non-portable": "~",
  "needs-review": "?",
} as const;

const DIAGNOSTIC_TONE: Readonly<Record<Kind, UiTone>> = {
  generated: "ok",
  rewritten: "info",
  dropped: "warn",
  "needs-review": "warn",
  "non-portable": "error",
  unsupported: "error",
};

const DIAGNOSTIC_ORDER = [
  "unsupported",
  "non-portable",
  "needs-review",
  "dropped",
  "rewritten",
  "generated",
] as const;

// Comment every physical line, including multiline plugin messages and paths.
export const comment = (text: string): string =>
  text
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/u)
    .map((line) => `# ${line}`)
    .join("\n");

const location = ({ sourceId, keyPath }: ConfigTranslateDiagnostic): string =>
  `${sourceId}:${keyPath.join(".")}`;

const groupReviews = (entries: readonly ConfigTranslateDiagnostic[]) => {
  const groups = new Map<string, PhpGroup>();
  const ordered: (ConfigTranslateDiagnostic | PhpGroup)[] = [];
  for (const diagnostic of entries) {
    const review = diagnostic.compatibility;
    if (diagnostic.kind !== "needs-review" || review?._tag !== "PhpExtensions") {
      ordered.push(diagnostic);
      continue;
    }
    const key = JSON.stringify([
      review.phpVersion,
      review.configured.toSorted(),
      review.missing.toSorted(),
      review.uncertain.toSorted(),
      review.unavailable.toSorted(),
      (review.projectRequires ?? []).toSorted(),
    ]);
    let group = groups.get(key);
    if (group === undefined) {
      group = { review, locations: new Set(), selectors: new Map() };
      groups.set(key, group);
      ordered.push(group);
    }
    group.locations.add(location(diagnostic));
    group.selectors.set(review.service, review.appendSelector);
  }
  return ordered;
};

// Plugin-provided selectors and values are data, not shell fragments.
const safeName = /^[a-z][a-z0-9_-]*$/u;

const phpActions = ({ review, selectors }: PhpGroup, declared: readonly string[]): string[] => {
  const { missing, projectRequires } = review;
  if (missing.length === 0) return [];
  const illustrative = (projectRequires?.length ?? 0) === 0;
  const additions = declared.filter((name) => safeName.test(name));
  if (illustrative) {
    const example = missing.includes("soap") ? "soap" : missing.find((name) => safeName.test(name));
    if (example !== undefined) additions.push(example);
  }
  if (additions.length === 0)
    return ["After conversion, check lando app:config and add only the extensions each service needs."];

  const commands: string[] = [];
  const manual: string[] = [];
  for (const [service, selector] of selectors) {
    const path = `services.${service}.extensions[+]`;
    if (!safeName.test(service) || selector !== path) {
      manual.push(service);
      continue;
    }
    for (const name of additions) commands.push(`lando app:config:set '${path}' ${name}`);
  }
  const actions: string[] = [];
  if (commands.length > 0) {
    actions.push(
      illustrative
        ? "Optional example after conversion, only where needed:"
        : "After conversion, add only where needed:",
      ...commands,
    );
  }
  if (manual.length > 0)
    actions.push(`For ${manual.join(", ")}, check lando app:config and append needed names to extensions.`);
  return actions;
};

const phpReviewRow = (group: PhpGroup): UiRow => {
  const { review, locations, selectors } = group;
  const { phpVersion, configured, missing, uncertain, unavailable, projectRequires = [] } = review;
  const details: string[] = [];
  if (projectRequires.length > 0)
    details.push(`Root composer.json requires ${projectRequires.map((name) => `ext-${name}`).join(", ")}.`);
  const declared = missing.filter((name) => projectRequires.includes(name));
  if (missing.length > 0) {
    const rest = missing.filter((name) => !projectRequires.includes(name));
    details.push(`Missing (installable via extensions): ${[...declared, ...rest].join(", ")}`);
  }
  if (configured.length > 0) details.push(`Already selected: ${configured.join(", ")}`);
  if (uncertain.length > 0)
    details.push(`Selection unknown: ${uncertain.join(", ")}. Check lando app:config before adding.`);
  if (unavailable.length > 0) {
    const names = unavailable.map((name) =>
      phpVersion === "8.6" && name === "imap" ? "imap (also absent in Lando 3)" : name,
    );
    details.push(`Unavailable via extensions: ${names.join(", ")}. Consider build.artifact if compatible.`);
  }
  const actions = phpActions(group, declared);
  return {
    label: [...locations].join(", "),
    tone: DIAGNOSTIC_TONE["needs-review"],
    value: `[needs-review] PHP ${phpVersion} extensions: ${[...selectors.keys()].join(", ")}`,
    detail: details.join("\n"),
    ...(actions.length === 0 ? {} : { remedy: actions.join("\n") }),
  };
};

type Siblings = {
  readonly diagnostic: ConfigTranslateDiagnostic;
  readonly leaves: Array<string | number>;
};

const siblingLocation = ({ diagnostic, leaves }: Siblings): string => {
  const path = [...diagnostic.keyPath.slice(0, -1), `{${leaves.join(", ")}}`];
  return `${diagnostic.sourceId}:${path.join(".")}`;
};

export const translateDiagnosticReport = (diagnostics: readonly ConfigTranslateDiagnostic[]) => {
  const summary: string[] = [];
  const rows: UiRow[] = [];
  const body: string[] = [];
  for (const kind of DIAGNOSTIC_ORDER) {
    const entries = diagnostics.filter((diagnostic) => diagnostic.kind === kind);
    if (entries.length === 0) continue;
    const blocking = kind === "unsupported" || kind === "non-portable";
    summary.push(`${entries.length} ${kind}${blocking ? " (blocks --write)" : ""}`);

    // Ordinary siblings share a location only in comments, not in the write receipt's UI rows.
    const siblings = new Map<string, Siblings>();
    const notes: { readonly row: UiRow; readonly group?: Siblings }[] = [];
    for (const entry of groupReviews(entries)) {
      if ("review" in entry) {
        const row = phpReviewRow(entry);
        rows.push(row);
        notes.push({ row });
        continue;
      }
      const { sourceId, keyPath, message, remediation } = entry;
      const row: UiRow = {
        label: location(entry),
        tone: DIAGNOSTIC_TONE[kind],
        value: `[${kind}] ${message}`,
        ...(kind === "generated" || kind === "rewritten" || remediation === undefined
          ? {}
          : { remedy: remediation }),
      };
      rows.push(row);
      const parent = keyPath.length === 0 ? null : keyPath.slice(0, -1);
      const key = JSON.stringify([sourceId, parent, message, remediation]);
      let group = siblings.get(key);
      if (group === undefined) {
        group = { diagnostic: entry, leaves: [] };
        siblings.set(key, group);
        notes.push({ row, group });
      }
      const leaf = keyPath.at(-1);
      if (leaf !== undefined) group.leaves.push(leaf);
    }
    for (const { row, group } of notes) {
      const label = group !== undefined && group.leaves.length > 1 ? siblingLocation(group) : row.label;
      body.push(`${DIAGNOSTIC_GLYPH[kind]} ${row.value} (${label})`);
      if (row.detail !== undefined) body.push(`  ${row.detail.replaceAll("\n", "\n  ")}`);
      if (row.remedy !== undefined)
        body.push(
          group === undefined ? `  ${row.remedy.replaceAll("\n", "\n    ")}` : `  Next: ${row.remedy}`,
        );
    }
  }
  return { rows, comments: summary.length === 0 ? "" : comment([summary.join(", "), ...body].join("\n")) };
};
