/**
 * What `lando app:config:translate --from lando3` does to an app when some of its files are already Lando 4.
 *
 * Each layout picks the files an app has, the ones that are Lando 4, and the one that names the recipe. Either
 * the converted app matches a full conversion of the same Lando 3 files, or nothing is converted and the
 * refusal names the files. A Lando 4 file never changes, and a second run does nothing.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import { makeConfigTranslators } from "@lando/lando3";
import { configTranslators } from "@lando/lando4";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, ManagedRuntime, Result } from "effect";
import { appConfigTranslate } from "../../src/cli/commands/app-config-translate.ts";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

type Files = Readonly<Record<string, string>>;
type Path = readonly (string | number)[];

const loaders = [
  makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get("lando3"),
  configTranslators.get("lando4"),
];
const translators = await Promise.all(
  loaders.map((load) => {
    if (load === undefined) throw new Error("Missing a production translator");
    return load();
  }),
);
const runtime = ManagedRuntime.make(pluginRegistryLayer({ user: false, app: false }));

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-layouts-"));
});
afterAll(async () => {
  await runtime.dispose();
  await rm(root, { recursive: true, force: true });
});

/** Every file Lando 3 read from an app, in load order. */
const FILES = [
  ".lando.dist.yml",
  ".lando.recipe.yml",
  ".lando.upstream.yml",
  ".lando.yml",
  ".lando.local.yml",
] as const;
type File = (typeof FILES)[number];
const [DIST, RECIPE, , MAIN] = FILES;

const tagOf = (file: string) => file.replace(/^\.lando\.?|\.?yml$/gu, "") || "main";

/** Recipe config, a recipe service, its companion, a service of its own, an event, and tasks. */
const legacyText = (file: File, isRecipe: boolean): string => {
  const tag = tagOf(file);
  return `${isRecipe ? "recipe: drupal11\n" : ""}config: {${isRecipe ? "via: nginx, " : ""}webroot: ${tag}, drush_uri: "https://${tag}.lndo.site"}
services:
  appserver: {overrides: {environment: {FROM_${tag}: "1"}}}
  appserver_nginx: {overrides: {environment: {EDGE_${tag}: "1"}}}
  worker: {type: "python:3.12", overrides: {environment: {FROM_${tag}: "1"}}}
events: {post-start: [{appserver: echo ${tag}}]}
tooling:
  task-${tag}: {service: appserver, cmd: echo ${tag}}
  phpunit: {description: ${tag}}
`;
};
/** What someone could write in Lando 4 form beside a recipe they have not converted yet. */
const lando4Text = (file: File): string => {
  const tag = tagOf(file);
  return `services:
  appserver:
    environment:
      FROM_${tag}: "1"
  worker:
    type: python:3.12
    environment:
      FROM_${tag}: "1"
    ports:
      - "8080:80"
tooling:
  task-${tag}:
    service: appserver
    cmd: echo ${tag}
`;
};

const mapping = (value: unknown): Readonly<Record<string, unknown>> => (isPlainRecord(value) ? value : {});

/** Each setting: where Lando 3 wrote it, and where the converted app shows it. */
const settingsOf = (file: File): readonly { readonly key: Path; readonly now: Path }[] => {
  const tag = tagOf(file);
  return [
    { key: ["config", "webroot"], now: ["services", "appserver", "webroot"] },
    {
      key: ["config", "drush_uri"],
      now: ["services", "appserver", "environment", "DRUSH_OPTIONS_URI"],
    },
    { key: ["tooling", "phpunit"], now: ["tooling", "phpunit", "description"] },
    {
      key: ["services", "appserver", "overrides", "environment", `FROM_${tag}`],
      now: ["services", "appserver", "environment", `FROM_${tag}`],
    },
    {
      key: ["services", "appserver_nginx", "overrides", "environment", `EDGE_${tag}`],
      now: ["services", "edge", "environment", `EDGE_${tag}`],
    },
    { key: ["events", "post-start"], now: ["events", "post-start"] },
    { key: ["tooling", `task-${tag}`], now: ["tooling", `task-${tag}`] },
  ];
};

const newApp = async (files: Files): Promise<string> => {
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(join(app, name), text)));
  return app;
};

type Outcome =
  | {
      readonly _tag: "converted";
      readonly files: Files;
      readonly changed: readonly string[];
      readonly diagnostics: readonly ConfigTranslateDiagnostic[];
    }
  | { readonly _tag: "refused"; readonly text: string };

/** The app after `lando app:config:translate --from lando3`, for these `--file` options. */
const translate = async (files: Files, selected: readonly string[] = []): Promise<Outcome> => {
  const cwd = await newApp(files);
  const result = await runtime.runPromise(
    appConfigTranslate({
      cwd,
      from: "lando3",
      files: selected,
      translators,
      privateFileAccess: ownerOnlyFileAccess,
    }).pipe(Effect.result),
  );
  if (Result.isFailure(result)) {
    const { message, remediation = "" } = result.failure;
    return { _tag: "refused", text: `${message}\n${remediation}` };
  }
  if (result.success.mode !== "preview") throw new Error("Expected a preview.");
  const { targets, deletions, diagnostics } = result.success;
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  const next = new Map(Object.entries(files));
  for (const { sourceId } of deletions) next.delete(String(sourceId));
  for (const { path, content } of targets) next.set(path.slice(cwd.length + 1), content);
  const names = new Set([...Object.keys(files), ...next.keys()]);
  return {
    _tag: "converted",
    files: Object.fromEntries(next),
    changed: [...names].filter((name) => files[name] !== next.get(name)),
    diagnostics,
  };
};
const converted = async (files: Files, selected?: readonly string[]) => {
  const outcome = await translate(files, selected);
  if (outcome._tag === "refused") throw new Error(outcome.text);
  return outcome;
};

const load = async (files: Files): Promise<unknown> => {
  // An app with no name takes the folder's, so every app here loads from a folder of one name.
  const app = join(await newApp({}), "app");
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(join(app, name), text)));
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  return JSON.parse(JSON.stringify(document));
};

test("keeps a literal service URL in a task when nginx takes over the routes", async () => {
  const main = `name: app
recipe: lamp
config: {php: "8.3"}
tooling:
  say: {service: appserver, cmd: "echo 'services.appserver.url'"}
`;
  const before = await converted({ [MAIN]: main });
  const after = await converted(
    {
      ...before.files,
      ".lando.upstream.yml": `lando: "^4"
tooling:
  show:
    service: appserver
    cmd: "echo services.appserver.url {{ services.appserver.url }}"
`,
      ".lando.local.yml": "services: {appserver: {via: nginx}}\n",
    },
    [".lando.local.yml"],
  );
  const app = mapping(await load(after.files));
  expect(mapping(mapping(app.services).appserver).via).toBe("fpm");
  expect(mapping(mapping(app.tooling).say).cmd).toBe("echo 'services.appserver.url'");
  expect(mapping(mapping(app.tooling).show).cmd).toBe(
    'echo services.appserver.url {{ services["appserver-nginx"].url }}',
  );
});

test("keeps a command with an escaped expression when the named service is removed", async () => {
  const main = `name: app
services: {one: {type: "node:22"}, side: {type: "node:22"}}
tooling:
  say: {service: one, cmd: "echo '{{ services.side.port }}'"}
`;
  const before = await converted({ [MAIN]: main });
  const after = await converted({ ...before.files, ".lando.local.yml": "services: {side: false}\n" }, [
    ".lando.local.yml",
  ]);
  const app = mapping(await load(after.files));
  expect(mapping(app.services).side).toBeUndefined();
  expect(mapping(mapping(app.tooling).say).cmd).toBe("echo '{{ services.side.port }}'");
});

test("moves comments from a comments-only recipe file to the distribution layer", async () => {
  const after = await converted({
    [MAIN]: "name: app\nrecipe: lamp\n",
    [RECIPE]: "# keep this project note\n# and this one\n",
  });
  expect(after.files[RECIPE]).toBeUndefined();
  expect(after.files[DIST]).toContain("# keep this project note\n# and this one\n");
});

test("keeps a deduplicated run list's comment with the service's build section", async () => {
  const user = ".lando.user.yml";
  const after = await converted({
    [MAIN]: 'name: app\nservices: {web: {type: "node:24"}}\n',
    ".lando.local.yml": 'services: {web: {run: ["make install"]}}\n',
    [user]: `services:
  web:
    type: apache
    # why these build steps run
    run: ["make install"]
    build: ["echo prepare"]
`,
  });
  expect(after.files[user]).toContain("\n    # why these build steps run\n    build:");
});

test("keeps whose mail an earlier file caught when a later one names MailHog again", async () => {
  const before = await converted({
    [MAIN]: "name: app\nservices: {web: {type: 'php:8.3'}, hog: {type: mailhog, hogfrom: [web]}}\n",
  });
  const after = await converted(
    { ...before.files, ".lando.local.yml": "services: {hog: {type: mailhog, portforward: 8026}}\n" },
    [".lando.local.yml"],
  );
  const hog = mapping(mapping(mapping(await load(after.files)).services).hog);
  expect(hog).toMatchObject({ type: "mailpit", mailFrom: ["web"] });
});

test.each([
  ["other/public", "php /app/other/artisan"],
  ["public", "php /app/artisan"],
])("a later web root of %s moves the script that a converted task runs", async (webroot, command) => {
  const files = {
    [MAIN]: "name: a\nrecipe: laravel\nconfig: {webroot: site/public}\n",
    ".lando.local.yml": `config: {webroot: ${webroot}}\n`,
  };
  const before = await converted(files, [MAIN]);
  expect(Bun.YAML.parse(before.files[MAIN] ?? "")).toHaveProperty(
    "tooling.artisan.cmd",
    "php /app/site/artisan",
  );
  const after = await converted(before.files, [".lando.local.yml"]);
  expect(Bun.YAML.parse(after.files[".lando.local.yml"] ?? "")).toHaveProperty(
    "tooling.artisan.cmd",
    command,
  );
});

test("a later file's PHP version replaces the exact Composer in recipe.options that it can't run", async () => {
  const before = await converted({
    [MAIN]: "name: app\nrecipe: symfony\nconfig: {php: '8.2', composer_version: 2.7.7}\n",
  });
  const after = await converted(
    { ...before.files, ".lando.local.yml": 'services: {appserver: {type: "php:8.5"}}\n' },
    [".lando.local.yml"],
  );
  const appserver = mapping(mapping(mapping(await load(after.files)).services).appserver);
  expect(appserver).toMatchObject({ type: "php:8.5", composer: { version: "2" } });
  const review = after.diagnostics.find(({ message }) => message.includes("2.7.7"));
  expect(review).toMatchObject({ kind: "needs-review", keyPath: ["services", "appserver", "type"] });
  expect(review?.message).toContain("not recipe.options.composer");
});

test("does not say a database reset keeps a phpMyAdmin service removed by the same file", async () => {
  const before = await converted({
    [MAIN]: "name: app\nrecipe: joomla\nservices: {pma: {type: phpmyadmin}}\n",
  });
  const after = await converted(
    { ...before.files, ".lando.local.yml": "services: {pma: null, database: null, hog: {type: mailhog}}\n" },
    [".lando.local.yml"],
  );
  const app = mapping(await load(after.files));
  expect(mapping(app.services).pma).toBeUndefined();
  const notes = after.diagnostics.filter(
    ({ kind, keyPath }) => kind === "needs-review" && keyPath.join(".") === "services.database",
  );
  expect(notes.map(({ message }) => message).join("\n")).toContain("services.database");
  expect(notes.map(({ message }) => message).join("\n")).not.toContain("services.pma");
});

/** One value for each condition of the recipe's variants that the converted files don't already meet. */
const CHANGES = [undefined, ["webserver", "apache"], ["cron", "true"], ["testing", "true"]] as const;
type Change = (typeof CHANGES)[number];

/** What `lando app:config:set recipe.options.<name> <value>` does: edit the last file that has the option. */
const withOption = (files: Files, change: Change): Files => {
  if (change === undefined) return files;
  const [name, value] = change;
  const names = FILES.filter((file) => files[file] !== undefined);
  const recipeIn = (file: File) => mapping(mapping(Bun.YAML.parse(files[file] ?? "")).recipe);
  const file =
    names.findLast((item) => Object.hasOwn(mapping(recipeIn(item).options), name)) ??
    names.find((item) => recipeIn(item).id !== undefined);
  if (file === undefined) throw new Error("Expected a converted file to name the recipe.");
  const text = files[file] ?? "";
  const line = new RegExp(`^    ${name}: .*$`, "mu");
  const next = line.test(text)
    ? text.replace(line, `    ${name}: ${value}`)
    : text.replace(/^ {2}options:$/mu, `  options:\n    ${name}: ${value}`);
  expect(mapping(mapping(mapping(Bun.YAML.parse(next)).recipe).options)).toHaveProperty(name);
  return { ...files, [file]: next };
};

/** The app after each change. */
const loadChanged = (files: Files): Promise<readonly unknown[]> =>
  Promise.all(CHANGES.map((change) => load(withOption(files, change))));

/** Every path where two apps differ. */
const differences = (value: unknown, wanted: unknown, path: Path = []): readonly Path[] => {
  if (Bun.deepEquals(value, wanted)) return [];
  if (!isPlainRecord(value) || !isPlainRecord(wanted)) return [path];
  return [...new Set([...Object.keys(value), ...Object.keys(wanted)])].flatMap((key) =>
    differences(value[key], wanted[key], [...path, key]),
  );
};
const startsWith = (path: Path, prefix: Path) => prefix.every((key, index) => path[index] === key);

interface Layout {
  readonly files: readonly File[];
  readonly recipe: File;
  readonly lando4: readonly File[];
}
const subsets = <A>(items: readonly A[]): readonly (readonly A[])[] =>
  Array.from({ length: 2 ** items.length }, (_, mask) => items.filter((_item, index) => mask & (1 << index)));

/** .lando.recipe.yml is never Lando 4. */
const layoutsOf = (files: readonly File[]): readonly Layout[] =>
  files.flatMap((recipe) =>
    subsets(files)
      .filter((lando4) => lando4.length > 0 && lando4.length < files.length && !lando4.includes(RECIPE))
      .map((lando4) => ({ files, recipe, lando4 })),
  );

const pick = (texts: Files, names: readonly File[]): Files =>
  Object.fromEntries(names.map((name) => [name, texts[name] ?? ""]));

/** A full conversion of these files, and of the .lando.yml every app needs. Several layouts start from or compare with the same one. */
const fullConversions = new Map<string, Promise<Files>>();
const convertAll = (texts: Files): Promise<Files> => {
  const key = JSON.stringify(texts);
  const known = fullConversions.get(key) ?? converted({ [MAIN]: "", ...texts }).then(({ files }) => files);
  fullConversions.set(key, known);
  return known;
};
const loads = new Map<string, Promise<readonly unknown[]>>();
const loadOnce = (files: Files) => {
  const key = JSON.stringify(files);
  const known = loads.get(key) ?? loadChanged(files);
  loads.set(key, known);
  return known;
};

/** The Lando 4 file that stops the conversion, and a Lando 3 file it stops. .lando.recipe.yml becomes .lando.dist.yml. */
const blockersOf = ({ files, recipe, lando4 }: Layout): readonly [File, File] | undefined => {
  const place = (file: File) => FILES.indexOf(file === RECIPE ? DIST : file);
  const lando3 = files.filter((file) => !lando4.includes(file));
  if (lando3.includes(RECIPE) && lando4.includes(DIST)) return [DIST, RECIPE];
  const [lowest] = lando3;
  const highest = lando3.at(-1);
  if (lowest === undefined || highest === undefined) return undefined;
  const blocker = lando4.find(
    (file) => place(file) > place(lowest) && (file === recipe || place(file) < place(highest)),
  );
  return blocker === undefined ? undefined : [blocker, lowest];
};

const check = async (layout: Layout): Promise<readonly unknown[]> => {
  const { files, recipe, lando4 } = layout;
  const legacy = Object.fromEntries(files.map((file) => [file, legacyText(file, file === recipe)]));
  const lando3 = files.filter((file) => !lando4.includes(file));
  // Files that share a recipe were converted together. Without one, someone wrote them by hand.
  const isConverted = lando4.includes(recipe);
  const kept = isConverted
    ? await convertAll(pick(legacy, lando4))
    : Object.fromEntries(lando4.map((file) => [file, lando4Text(file)]));
  const app = { ...kept, ...pick(legacy, lando3) };

  const plain = await translate(app);
  const blockers = blockersOf(layout);
  if (plain._tag === "refused" || blockers !== undefined) {
    const named = blockers?.every((file) => plain._tag === "refused" && plain.text.includes(file));
    return named === true ? [] : [{ blockers, plain }];
  }
  const problems: unknown[] = [];
  const touched = lando4.filter((file) => plain.files[file] !== app[file]);
  if (touched.length > 0) problems.push({ touched });
  const again = await converted(plain.files);
  if (again.changed.length + again.diagnostics.length > 0) problems.push({ again });
  const selected = await converted(app, lando3);
  if (!Bun.deepEquals(selected, plain)) problems.push({ selected });

  // Lando 4 files below count as part of the full conversion, and the ones above win as written.
  const top = files.indexOf(lando3.at(-1) ?? MAIN);
  const compared = isConverted ? files.slice(0, top + 1) : lando3;
  const above = pick(app, isConverted ? files.slice(top + 1) : lando4);
  const full = { ...(await convertAll(pick(legacy, compared))), ...above };
  if (Bun.deepEquals(plain.files, full)) return problems;
  const [loaded, expected] = await Promise.all([loadOnce(plain.files), loadOnce(full)]);
  const noted = lando3.flatMap((file) =>
    settingsOf(file).filter(({ key }) =>
      plain.diagnostics.some(
        ({ kind, sourceId, keyPath }) =>
          (kind === "dropped" || kind === "needs-review") && sourceId === file && startsWith(keyPath, key),
      ),
    ),
  );
  for (const [index, change] of CHANGES.entries())
    for (const path of differences(loaded[index], expected[index]))
      if (!noted.some(({ now }) => startsWith(path, now))) problems.push({ change, path });
  return problems;
};

// Every app has a .lando.yml. Four files repeat what three and five show.
const cases = subsets(FILES)
  .filter((files) => files.includes(MAIN) && files.length > 1 && files.length !== 4)
  .map((files) => ({ label: files.join(", "), layouts: layoutsOf(files) }));
test.each(cases)(
  "an app with $label converts as a whole or not at all, whichever files are Lando 4",
  async ({ layouts }) => {
    const failed: unknown[] = [];
    for (const layout of layouts) {
      const problems = await check(layout);
      if (problems.length > 0) failed.push({ ...layout, problems });
    }
    expect(failed).toEqual([]);
  },
  60_000,
);
