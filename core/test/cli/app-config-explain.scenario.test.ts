import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Schema } from "effect";

import { AppConfigExplainResultSchema } from "../../src/cli/commands/app-config-explain.ts";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { type RunResult, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const { producer: lampProducer } = bundledRecipe("lamp");

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-config-explain-scenario-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> =>
  runSource({ root: cwd }, args);

/** A lamp Landofile with a chosen `php` and a taken-over `webroot` site. */
const MANAGED_LANDOFILE = [
  "name: explain-demo",
  "recipe:",
  "  id: lamp",
  "  options:",
  '    composer: "2"',
  "    database: mariadb:11.4",
  '    php: "8.2"',
  "    webroot: .",
  "  producer:",
  `    contentDigest: ${lampProducer.contentDigest}`,
  `    manifestVersion: ${lampProducer.manifestVersion}`,
  `    packageName: "${lampProducer.packageName}"`,
  `    recipeId: ${lampProducer.recipeId}`,
  `    sourceKind: ${lampProducer.sourceKind}`,
  `  version: ${lampProducer.manifestVersion}`,
  "runtime: 4",
  "services:",
  "  appserver:",
  '    type: "php:{{ recipe.php }}"',
  "    webroot: .",
  "  database:",
  '    type: "{{ recipe.database }}"',
  "",
].join("\n");

const decodeResult = (stdout: string) => {
  const envelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(stdout));
  expect(envelope.apiVersion).toBe("v4");
  expect(envelope.command).toBe("app:config:explain");
  expect(envelope.ok).toBe(true);
  return Schema.decodeUnknownSync(AppConfigExplainResultSchema)(envelope.result);
};

describe("lando app:config:explain CLI", () => {
  test.each(["rename", "delete", "insert", "reorder", "convert"] as const)(
    "matches Drupal snapshot sites after %s",
    async (edit) => {
      await withTempCwd(async (dir) => {
        const file = join(dir, ".lando.yml");
        if (edit === "convert") {
          await writeFile(file, "name: converted\nrecipe: drupal11\n");
          const result = await runCli(["app:config:translate", "--from", "lando3", "--write"], dir);
          expect(result.exitCode, result.stderr).toBe(0);
        } else {
          const init = await runCli(
            ["init", ".", "--recipe=drupal", "--answer=webserver=nginx", "--name=example", "--yes"],
            dir,
          );
          expect(init.exitCode, init.stderr).toBe(0);
          const original = await readFile(file, "utf8");
          const [base, apache, nginx, ...rest] = original.split("\n  - when:");
          const edits = {
            rename: original
              .replace("recipe:\n", "recipe:\n  services:\n    edge: front\n")
              .replace("        edge:", "        front:")
              .replaceAll("services.edge.", "services.front."),
            delete: [base, nginx, ...rest].join("\n  - when:"),
            insert: [base, apache, " false\n    config:\n      x-custom: true", nginx, ...rest].join(
              "\n  - when:",
            ),
            reorder: [base, nginx, apache, ...rest].join("\n  - when:"),
          };
          await writeFile(file, edits[edit]);
        }
        const migrate = await runCli(["app:config:migrate", "--dry-run", "--format=json"], dir);
        expect(JSON.parse(migrate.stdout).result).toMatchObject({
          status: "no-op",
          noMutation: "already-current",
          edges: [],
        });
        const explain = await runCli(["app:config:explain", "--format=json"], dir);
        const report = decodeResult(explain.stdout);
        expect(report.comparison.status).toBe("matched");
        expect(
          report.options.flatMap((option) => option.takenOver.map((site) => [site.path, site.currentValue])),
        ).toEqual(edit === "delete" ? [["variants[0].when", "(absent)"]] : []);
        if (edit === "rename") {
          expect(report.services).toEqual([{ generated: "edge", current: "front" }]);
          expect(
            report.options.find((option) => option.name === "webroot")?.references.map((site) => site.path),
          ).toContain("variants[1].config.services.front.webroot");
        }
      });
    },
    sourceCliTestTimeout(3),
  );

  test("reports managed and taken-over sites through the machine envelope", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), MANAGED_LANDOFILE);
      const result = await runCli(["app:config:explain", "--format=json"], dir);

      expect(result.exitCode).toBe(0);
      const report = decodeResult(result.stdout);
      expect(report.comparison).toEqual({
        status: "matched",
        snapshotVersion: lampProducer.manifestVersion,
      });

      const php = report.options.find((option) => option.name === "php");
      expect(php?.status).toBe("chosen-by-value");
      expect(php?.references.map((site) => site.path)).toEqual(["services.appserver.type"]);

      const webroot = report.options.find((option) => option.name === "webroot");
      expect(webroot?.takenOver.map((site) => site.path)).toEqual(["services.appserver.webroot"]);
    });
  });

  test("blocks bare provenance without failing the command", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        'name: explain-demo\nrecipe: lamp\nruntime: 4\nservices:\n  appserver:\n    type: "php:{{ recipe.php }}"\n',
      );
      const result = await runCli(["app:config:explain", "--format=json"], dir);

      expect(result.exitCode).toBe(0);
      const report = decodeResult(result.stdout);
      expect(report.form).toBe("bare");
      expect(report.comparison.status === "blocked" ? report.comparison.reason : "matched").toBe(
        "bare-provenance",
      );
    });
  });

  test("renders a human report through the space-separated phrase", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), MANAGED_LANDOFILE);
      const result = await runCli(["app", "config", "explain"], dir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Recipe: lamp");
      expect(result.stdout).toContain("Comparison: matched against snapshot");
      expect(result.stdout).toContain("status: chosen-by-value");
      expect(result.stdout).toContain("taken over: services.appserver.webroot");
    });
  });
});
