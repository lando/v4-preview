import { expect, test } from "bun:test";
import { resolve } from "node:path";

import ts from "@typescript/typescript6";

import { scanComments } from "../../../scripts/boundary/literals.ts";
import { ALL_PACKAGE_SOURCE_ROOTS } from "../../../scripts/boundary/workspace-roots.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const GENERATED_BANNER_MARKER = "**GENERATED FILE** — do not edit by hand.";

interface RawWriteMaskSite {
  readonly file: string;
  readonly line: number;
  readonly expression: string;
}

interface WriteMaskAllowlistEntry {
  readonly file: string;
  readonly expression: string;
  readonly reason: string;
}

/**
 * The only shipped-code exceptions to routing host write-safety checks through
 * `@lando/paths/private-write`. Every entry matches exactly one site; a stale
 * entry or a second copy in an allowlisted file fails the scan.
 */
const ALLOWED_WRITE_MASKS: readonly WriteMaskAllowlistEntry[] = [
  {
    file: "paths/src/private-write.ts",
    expression: 'if ((bits & 0o002) !== 0) return { private: false, reason: "world-writable" };',
    reason: "The shared write-access proof itself tests the world-write bit.",
  },
  {
    file: "paths/src/private-write.ts",
    expression: "if ((bits & 0o020) === 0) return { private: true };",
    reason: "The shared write-access proof itself tests the group-write bit.",
  },
  {
    file: "engine/src/host/root-privacy-repair.ts",
    expression:
      'target.policy === "0700" ? (verifiedBits & 0o7777) === 0o700 : (verifiedBits & 0o022) === 0;',
    reason:
      "Verifies the exact mode just written by fchmod in the descriptor-bound repair; not a refusal verdict.",
  },
  {
    file: "engine/src/template-run/linux-managed-export.ts",
    expression: "if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) return false;",
    reason:
      "Trusts the root-installed export bridge only when every ancestor is root-owned with no group or other write, stricter than the user write rule.",
  },
  {
    file: "paths/src/testing.ts",
    expression: "if ((mode & 0o022) !== 0)",
    reason:
      "Test-only temp base selection rejects any group write, stricter than the rule, so fixture group hosts decide the verdicts.",
  },
  {
    file: "plugins/provider-lando/src/catatonit-installation.ts",
    expression: "if ((info.mode & 0o022) !== 0) await chmod(dir, info.mode & 0o755);",
    reason:
      "Tightens group/other write bits by chmod on a Lando-managed notices directory after its owner, directory, and symlink checks; not a refusal verdict.",
  },
  {
    file: "plugins/provider-lando/src/catatonit-provision.ts",
    expression: "if ((info.mode & 0o022) !== 0) await chmod(options.runtimeBinDir, info.mode & 0o755);",
    reason:
      "Tightens group/other write bits by chmod on a Lando-managed runtime directory after its owner, directory, and symlink checks; not a refusal verdict.",
  },
  {
    file: "plugins/service-lando/src/services/node-package-cache.ts",
    expression: "if ((stat.mode & 0o300) !== 0o300 || (stat.mode & 0o022) !== 0) return false;",
    reason: "Runs inside the container against cache paths, not a host safety check.",
  },
];

/** Group/other write bits: owner bits 0o0, group 0o020, other 0o002, or both. */
const isGroupOrOtherWriteOctalLiteral = (text: string): boolean => {
  const match = /^0[oO]([0-7]+)n?$/u.exec(text);
  if (match === null) return false;
  const digits = match[1];
  if (digits === undefined) return false;
  const value = Number.parseInt(digits, 8);
  return value === 0o2 || value === 0o20 || value === 0o22;
};

const WRITE_OCTAL = "0[oO][0-7]+n?";
const MASK_AFTER_AMPERSAND = new RegExp(`(?<!&)&(?![&=])\\s*(${WRITE_OCTAL})(?![\\w$])`, "gu");
const MASK_BEFORE_AMPERSAND = new RegExp(`(?<![\\w$])(${WRITE_OCTAL})\\s*&(?![&=])`, "gu");
const SYMBOLIC_WRITE_BITS = /\bS_IW(?:GRP|OTH)\b/gu;

const blankComments = (source: ts.SourceFile): string => {
  const comments = scanComments(source);
  if (comments.length === 0) return source.text;
  const parts: string[] = [];
  let cursor = 0;
  for (const comment of comments) {
    parts.push(source.text.slice(cursor, comment.start));
    parts.push(comment.value.replace(/[^\r\n]/gu, " "));
    cursor = comment.end;
  }
  parts.push(source.text.slice(cursor));
  return parts.join("");
};

/**
 * Finds raw group/other write-bit mask expressions (`mode & 0o022`, `bits & 0o02n`)
 * and symbolic `S_IWGRP` / `S_IWOTH` uses in shipped text, including inline
 * scripts embedded in template literals such as the container cache preload.
 * Comments are blanked before matching so example expressions stay out of scope.
 */
const scanRawWriteMasks = (file: string, text: string): readonly RawWriteMaskSite[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const firstStatementStart = source.statements[0]?.getStart(source) ?? source.end;
  if (text.slice(0, firstStatementStart).includes(GENERATED_BANNER_MARKER)) return [];
  const scanned = blankComments(source);
  const lines = source.text.split(/\r?\n/u);
  const found: Array<{ readonly index: number; readonly site: RawWriteMaskSite }> = [];
  const record = (index: number): void => {
    const { line } = source.getLineAndCharacterOfPosition(index);
    found.push({
      index,
      site: {
        file,
        line: line + 1,
        expression: lines[line]?.trim() ?? "",
      },
    });
  };
  for (const pattern of [MASK_AFTER_AMPERSAND, MASK_BEFORE_AMPERSAND]) {
    for (const match of scanned.matchAll(pattern)) {
      const literal = match[1];
      if (match.index === undefined || literal === undefined) continue;
      if (isGroupOrOtherWriteOctalLiteral(literal)) record(match.index);
    }
  }
  for (const match of scanned.matchAll(SYMBOLIC_WRITE_BITS)) {
    if (match.index !== undefined) record(match.index);
  }
  return found.sort((left, right) => left.index - right.index).map(({ site }) => site);
};

const rawWriteMaskProblems = (
  sites: readonly RawWriteMaskSite[],
  allowlist: readonly WriteMaskAllowlistEntry[],
): readonly string[] => {
  const entries = allowlist.map((entry) => ({ entry, used: false }));
  const problems: string[] = [];
  for (const site of sites) {
    const allowed = entries.find(
      (candidate) =>
        !candidate.used &&
        candidate.entry.file === site.file &&
        candidate.entry.expression === site.expression,
    );
    if (allowed !== undefined) {
      allowed.used = true;
      continue;
    }
    problems.push(
      `${site.file}:${site.line} uses raw write-bit check \`${site.expression}\`; use writeAccessVerdict or ancestryWriteRefusal from @lando/paths/private-write, or add an allowlist entry with a reason.`,
    );
  }
  for (const { entry, used } of entries) {
    if (!used) {
      problems.push(
        `allowlist entry ${entry.file} \`${entry.expression}\` (${entry.reason}) no longer matches any raw write-bit check; remove or update it.`,
      );
    }
  }
  return problems;
};

const isExcludedSourcePath = (file: string): boolean => {
  const segments = file.split("/");
  return (
    segments.includes("test") ||
    segments.includes("tests") ||
    segments.includes("__tests__") ||
    segments.includes("generated") ||
    file.endsWith(".d.ts") ||
    file.endsWith(".generated.ts")
  );
};

test("reports raw group/other write masks and symbolic write-bit names", () => {
  const fixture = [
    "if ((stat.mode & 0o022) !== 0) {}",
    "const big = bits & 0o02n;",
    "const padded = (bits & 0o020);",
    "const reversed = 0o2 & mode;",
    "const flags = S_IWOTH;",
    "const group = S_IWGRP;",
  ].join("\n");

  expect(scanRawWriteMasks("fixture.ts", fixture)).toEqual([
    { file: "fixture.ts", line: 1, expression: "if ((stat.mode & 0o022) !== 0) {}" },
    { file: "fixture.ts", line: 2, expression: "const big = bits & 0o02n;" },
    { file: "fixture.ts", line: 3, expression: "const padded = (bits & 0o020);" },
    { file: "fixture.ts", line: 4, expression: "const reversed = 0o2 & mode;" },
    { file: "fixture.ts", line: 5, expression: "const flags = S_IWOTH;" },
    { file: "fixture.ts", line: 6, expression: "const group = S_IWGRP;" },
  ]);
});

test("ignores exact mode checks, non-mask octal literals, and comments", () => {
  const fixture = [
    "// mode & 0o022 in a comment line",
    "const safe = mode & 0o077;",
    "const exact = mode & 0o700;",
    "chmod(path, 0o755);",
    "const cleared = mode & ~0o022;",
    "const logical = flag && 0o022;",
  ].join("\n");

  expect(scanRawWriteMasks("fixture.ts", fixture)).toEqual([]);
});

test("reports unlisted sites, second copies, and stale allowlist entries", () => {
  const problems = rawWriteMaskProblems(
    [
      { file: "paths/src/example.ts", line: 12, expression: "const mode = bits & 0o022;" },
      { file: "paths/src/example.ts", line: 20, expression: "const mode = bits & 0o022;" },
    ],
    [
      {
        file: "paths/src/example.ts",
        expression: "const mode = bits & 0o022;",
        reason: "first copy only",
      },
      { file: "paths/src/gone.ts", expression: "const mode = bits & 0o020;", reason: "removed site" },
    ],
  );

  expect(problems).toEqual([
    "paths/src/example.ts:20 uses raw write-bit check `const mode = bits & 0o022;`; use writeAccessVerdict or ancestryWriteRefusal from @lando/paths/private-write, or add an allowlist entry with a reason.",
    "allowlist entry paths/src/gone.ts `const mode = bits & 0o020;` (removed site) no longer matches any raw write-bit check; remove or update it.",
  ]);
});

test("shipped source routes every host write-safety check through @lando/paths/private-write", async () => {
  const sites: RawWriteMaskSite[] = [];
  for (const root of [...ALL_PACKAGE_SOURCE_ROOTS, "core/bin"]) {
    // docs/src is the Astro site, not shipped runtime source.
    if (root === "docs/src") continue;
    for await (const path of new Bun.Glob(`${root}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}`).scan({
      cwd: REPO_ROOT,
    })) {
      const file = path.replaceAll("\\", "/");
      if (isExcludedSourcePath(file)) continue;
      const text = await Bun.file(resolve(REPO_ROOT, path)).text();
      if (!/0[oO]|S_IW(?:GRP|OTH)/u.test(text)) continue;
      sites.push(...scanRawWriteMasks(file, text));
    }
  }

  expect(rawWriteMaskProblems(sites, ALLOWED_WRITE_MASKS)).toEqual([]);
});
