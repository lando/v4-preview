#!/usr/bin/env bun
// Never writes into scanned apps. Paths and raw messages require --show-paths.
import { parseArgs } from "node:util";
import { makeConfigTranslators } from "@lando/lando3";
import { serviceTypeFacts } from "@lando/service-lando";
import { loadLando3TranslatorPorts } from "../core/src/recipes/lando3-ports.ts";
import { scanLando3Apps } from "./report-lando3-apps-data.ts";
import publicManifest from "./report-lando3-apps-public.json";
import { preparePublicApps } from "./report-lando3-apps-public.ts";
import { renderReport } from "./report-lando3-apps-render.ts";
import { resolveScanRoots } from "./report-lando3-apps-source.ts";

const help = `Usage: bun run scripts/report-lando3-apps.ts (<dir...> | --public) [--format=json] [--lint] [--show-paths]
  --public             Scan the pinned public GitHub sample, using the per-user cache.
  --lint               Lint an offline, in-memory copy of the converted Landofiles.
  --show-paths         Include app paths or pinned GitHub URLs and raw diagnostic messages.
                       Do not share this output for private directories.
  --exclude-dir NAME   Prune a local directory basename (repeatable).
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
          public: { type: "boolean" },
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
  const roots = args && !args.values.public ? await resolveScanRoots(args.positionals) : [];
  const format = args?.values.format;
  const exclude = new Set(args?.values["exclude-dir"]);
  if (
    (args?.values.public ? args.positionals.length > 0 || exclude.size > 0 : roots.length === 0) ||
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
  const sample = args?.values.public ? await preparePublicApps(publicManifest) : undefined;
  const showPaths = !!args?.values["show-paths"];
  const { report, exitCode } = await scanLando3Apps(await loader(), {
    roots: sample ? [...sample.paths.keys()] : roots,
    exclude,
    lint: !!args?.values.lint,
    showPaths,
  });
  process.exitCode = exitCode;
  return process.stdout.write(
    renderReport(
      sample
        ? {
            ...report,
            ...(report.apps && {
              apps: report.apps.map((app) => ({ ...app, path: sample.paths.get(app.path) ?? app.path })),
            }),
            publicSample: {
              pinned: sample.pinned,
              unavailable: sample.unavailable.length,
              ...(showPaths && { unavailableApps: sample.unavailable }),
            },
          }
        : report,
      format,
    ),
  );
}

if (import.meta.main)
  await main().catch(() => {
    process.exitCode = 1;
    process.stderr.write("Lando 3 app report could not complete.\n");
  });
