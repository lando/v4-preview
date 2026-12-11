import * as Schema from "effect/Schema";

const Issues = Schema.Array(
  Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      title: Schema.String,
      body: Schema.NullOr(Schema.String),
      state: Schema.Literals(["open", "closed"]),
      pull_request: Schema.optionalKey(Schema.Unknown),
      user: Schema.Struct({ login: Schema.String }),
    }),
  ),
);

export type ManagedIssueIdentity = {
  readonly title: string;
  readonly marker: string;
};

// Paginated REST listing scoped to github-actions[bot] includes closed issues,
// skips unrelated repo issues/PRs, and avoids the search index's create lag.
export const managedIssueListArgs = (repo: string): readonly string[] => [
  "api",
  "--paginate",
  "--slurp",
  `repos/${repo}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100`,
];

export const ownedReportIssues = (output: string, { title, marker }: ManagedIssueIdentity) =>
  Schema.decodeUnknownSync(Issues)(JSON.parse(output))
    .flat()
    .filter(
      (issue) =>
        issue.pull_request === undefined &&
        issue.title === title &&
        issue.user.login === "github-actions[bot]" &&
        issue.body?.startsWith(`${marker}\n`),
    );

// GitHub decodes HTML entities before it adds mentions and issue, SHA, and URL links, so
// entity-encoding untrusted text does not keep it inert. Its renderer adds none of those
// inside code spans, which also keep the raw issue body readable for agents.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Renders untrusted text as one inert, single-line code span. Inside a table cell, pass
 * `table: true` so a `|` cannot end the cell; elsewhere GitHub would show the backslash.
 */
export const reportCode = (text: string, { table = false }: { readonly table?: boolean } = {}): string => {
  const printable = text.replace(
    UNPRINTABLE,
    (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
  );
  const content = table ? printable.replaceAll("|", "\\|") : printable;
  const fence = "`".repeat(Math.max(0, ...Array.from(content.matchAll(/`+/g), ([run]) => run.length)) + 1);
  // CommonMark strips one space from each side when both are present.
  const padded = /^[` ]|[` ]$/.test(content) || content === "" ? ` ${content} ` : content;
  return `${fence}${padded}${fence}`;
};
