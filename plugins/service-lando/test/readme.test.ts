import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { serviceTypes } from "../src/index.ts";
import { listenerContracts } from "../src/service-type-facts.ts";
import { SUPPORTED_GO_FRAMEWORKS } from "../src/services/go.ts";
import { SUPPORTED_PHP_FRAMEWORKS } from "../src/services/php.ts";
import { SUPPORTED_PYTHON_FRAMEWORKS } from "../src/services/python.ts";
import { SUPPORTED_RUBY_FRAMEWORKS } from "../src/services/ruby.ts";

const README_PATH = fileURLToPath(new URL("../README.md", import.meta.url));

const readReadme = (): Promise<string> => readFile(README_PATH, "utf-8");

const findFrameworkSection = (readme: string): string => {
  const lines = readme.split("\n");
  const headerIndex = lines.findIndex((line) => /^##+\s+Framework presets/i.test(line));
  if (headerIndex === -1) {
    throw new Error("README is missing a '## Framework presets' section");
  }
  const next = lines
    .slice(headerIndex + 1)
    .findIndex((line) => /^##+\s+/.test(line) && !/^##+\s+Framework presets/i.test(line));
  const end = next === -1 ? lines.length : headerIndex + 1 + next;
  return lines.slice(headerIndex, end).join("\n");
};

const findLanguageRow = (section: string, language: string): string => {
  const lines = section.split("\n");
  const row = lines.find((line) => line.trim().startsWith(`| \`${language}\``));
  if (!row) throw new Error(`Framework presets table missing row for language: ${language}`);
  return row;
};

const parseSecondColumn = (row: string): string => {
  const cells = row.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|");
  return (cells[1] ?? "").trim();
};

const backtickedValues = (cell: string): string[] =>
  [...cell.matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "");

describe("@lando/service-lando README — framework presets table", () => {
  test("README exists at the package root", async () => {
    const contents = await readReadme();
    expect(contents.length).toBeGreaterThan(0);
  });

  test("documents a Framework presets table", async () => {
    const section = findFrameworkSection(await readReadme());
    expect(section).toMatch(/\|\s*Type\s*\|/);
    expect(section).toMatch(/\|\s*Supported\s+`framework:`\s+values\s*\|/);
  });

  test("matches the exact supported framework sets exported by each language runtime", async () => {
    const section = findFrameworkSection(await readReadme());
    const expectations: ReadonlyArray<{
      language: string;
      frameworks: ReadonlyArray<string>;
    }> = [
      { language: "php", frameworks: SUPPORTED_PHP_FRAMEWORKS },
      { language: "node", frameworks: [] },
      { language: "python", frameworks: SUPPORTED_PYTHON_FRAMEWORKS },
      { language: "ruby", frameworks: SUPPORTED_RUBY_FRAMEWORKS },
      { language: "go", frameworks: SUPPORTED_GO_FRAMEWORKS },
      { language: "dotnet", frameworks: [] },
      { language: "mssql", frameworks: [] },
      { language: "phpmyadmin", frameworks: [] },
      { language: "adminer", frameworks: [] },
    ];

    for (const expectation of expectations) {
      const cell = parseSecondColumn(findLanguageRow(section, expectation.language));
      if (expectation.frameworks.length === 0) {
        expect(cell).toBe("n/a");
      } else {
        expect(backtickedValues(cell).sort()).toEqual([...expectation.frameworks].sort());
      }
    }
  });

  test("accounts for every registered service family in the Framework presets section", async () => {
    const section = findFrameworkSection(await readReadme());
    const documentedFamilies = new Set(
      [...section.matchAll(/`([a-z0-9-]+)`/gu)].map((match) => match[1] ?? ""),
    );
    const registeredFamilies = [...new Set([...serviceTypes.keys()].map((id) => id.split(":")[0] ?? id))];

    for (const family of registeredFamilies) {
      expect(
        documentedFamilies.has(family),
        `README Framework presets section must mention \`${family}\``,
      ).toBe(true);
    }
  });

  test("documents Node inference and rejects framework on Node", async () => {
    const section = findFrameworkSection(await readReadme());
    const nodeRow = findLanguageRow(section, "node");

    expect(nodeRow).toContain("inferred");
    expect(nodeRow).toContain("packageRoot");
    expect(nodeRow).toContain("rejects `framework:`");
    expect(nodeRow).not.toContain("accepted for schema compatibility");
  });

  test("documents PHP webroot and AllowOverride alongside the WordPress preset", async () => {
    const phpRow = findLanguageRow(findFrameworkSection(await readReadme()), "php");

    expect(phpRow).toContain("webroot:");
    expect(phpRow).toContain("allowOverride:");
    expect(phpRow).toContain("`wordpress`");
  });

  test("Go row lists n/a and documents that Go has no framework presets", async () => {
    const readme = await readReadme();
    const goRow = findLanguageRow(findFrameworkSection(readme), "go");

    expect(parseSecondColumn(goRow)).toBe("n/a");
    expect(goRow).toContain("rejects `framework:`");
    expect(goRow).toContain("Echo");
    expect(goRow).toContain("Fiber");
    expect(goRow).not.toMatch(/`echo`|`fiber`|`gin`|`chi`/u);
  });

  test("README port defaults for Python and Ruby presets match listenerContracts", async () => {
    const section = findFrameworkSection(await readReadme());
    const contracts = listenerContracts();
    const pythonRow = findLanguageRow(section, "python");
    const rubyRow = findLanguageRow(section, "ruby");

    expect(pythonRow).toContain(String(contracts["python/django"]?.port));
    expect(pythonRow).toContain(String(contracts["python/fastapi"]?.port));
    expect(pythonRow).toContain(String(contracts["python/flask"]?.port));
    expect(rubyRow).toContain(String(contracts["ruby/rails"]?.port));
    expect(rubyRow).toContain(String(contracts["ruby/sinatra"]?.port));
  });
});
