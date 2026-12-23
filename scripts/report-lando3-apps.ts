#!/usr/bin/env bun
/**
 * Read-only maintainer report; never runs project code. Default output omits
 * app paths, names and values. --show-paths adds local paths for private use.
 */
import { parseArgs } from "node:util";
import { makeConfigTranslators } from "@lando/lando3";
import { serviceTypeFacts } from "@lando/service-lando";
import { loadLando3TranslatorPorts } from "../core/src/recipes/lando3-ports.ts";
import { scanLando3Apps } from "./report-lando3-apps-data.ts";
import { renderReport } from "./report-lando3-apps-render.ts";
import { resolveScanRoots } from "./report-lando3-apps-source.ts";

const help = `Usage: bun run scripts/report-lando3-apps.ts <dir...> [--format=json] [--lint] [--show-paths]
  --lint               Run offline planning lint on a temporary, in-memory copy of converted config only.
  --show-paths         Add local app paths for private use. By default no app paths, names or values are printed.
  --exclude-dir NAME   Skip directories with this basename (repeatable).
  --help               Show usage.

The scan never runs project code or writes into scanned directories.
Exit codes: 0 completed without crashes, 1 scan or converter crashed, 2 bad usage.`;

if (import.meta.main) {
  const options = (() => {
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
  if (options?.values.help) {
    process.stdout.write(`${help}\n`);
  } else {
    const roots = options === undefined ? [] : await resolveScanRoots(options.positionals);
    const format = options?.values.format;
    if (
      options === undefined ||
      roots.length === 0 ||
      (format !== "text" && format !== "json") ||
      options.values["exclude-dir"]?.some((name) => name === "" || /[/\\]/u.test(name))
    ) {
      process.stderr.write(`${help}\n`);
      process.exitCode = 2;
    } else {
      try {
        const ports = await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {});
        const loader = makeConfigTranslators(ports).get("lando3");
        if (loader === undefined) throw new Error("The bundled Lando 3 translator is unavailable.");
        const { report, exitCode } = await scanLando3Apps(await loader(), {
          roots,
          exclude: new Set(options.values["exclude-dir"]),
          lint: options.values.lint === true,
          showPaths: options.values["show-paths"] === true,
        });
        process.stdout.write(renderReport(report, format));
        process.exitCode = exitCode;
      } catch {
        // Unexpected error text can contain private paths or source YAML.
        process.stderr.write("Lando 3 app report could not complete.\n");
        process.exitCode = 1;
      }
    }
  }
}
