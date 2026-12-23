#!/usr/bin/env bun
// Read-only. App names, paths and nonpublic values are private unless --show-paths is used.
import { parseArgs } from "node:util";
import { makeConfigTranslators } from "@lando/lando3";
import { serviceTypeFacts } from "@lando/service-lando";
import { loadLando3TranslatorPorts } from "../core/src/recipes/lando3-ports.ts";
import { scanLando3Apps } from "./report-lando3-apps-data.ts";
import { renderReport } from "./report-lando3-apps-render.ts";
import { resolveScanRoots } from "./report-lando3-apps-source.ts";

const help = `Usage: bun run scripts/report-lando3-apps.ts <dir...> [--format=json] [--lint] [--show-paths]
  --lint               Lint an offline, in-memory copy of the converted Landofiles.
  --show-paths         Include private app paths and raw messages. Do not share this output.
  --exclude-dir NAME   Prune a directory basename (repeatable).
  --help               Show usage.
Reports count distinct sets, ignoring the top-level name. By default no paths, names,
or authored values except public version identifiers are printed. Never runs project
code or writes into scanned directories. Exit: 0 completed, 1 crashed, 2 bad usage.`;

async function main() {
  const args = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: {
          format: { type: "string", default: "text" },
          lint: { type: "boolean" },
          "show-paths": { type: "boolean" },
          "exclude-dir": { type: "string", multiple: true },
          help: { type: "boolean" },
        },
      });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return undefined;
    }
  })();
  if (args?.values.help) return process.stdout.write(`${help}\n`);
  const roots = args ? await resolveScanRoots(args.positionals) : [];
  const format = args?.values.format;
  const exclude = new Set(args?.values["exclude-dir"]);
  if (
    !roots.length ||
    (format !== "text" && format !== "json") ||
    [...exclude].some((name) => !name || /[/\\]/u.test(name))
  ) {
    process.exitCode = 2;
    return process.stderr.write(`${help}\n`);
  }
  const loader = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
    "lando3",
  );
  if (!loader) throw new Error("The bundled Lando 3 translator is unavailable.");
  const { report, exitCode } = await scanLando3Apps(await loader(), {
    roots,
    exclude,
    lint: !!args?.values.lint,
    showPaths: !!args?.values["show-paths"],
  });
  process.exitCode = exitCode;
  return process.stdout.write(renderReport(report, format));
}

if (import.meta.main)
  await main().catch(() => {
    process.exitCode = 1;
    process.stderr.write("Lando 3 app report could not complete.\n");
  });
