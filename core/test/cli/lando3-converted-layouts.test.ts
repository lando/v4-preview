/**
 * Converting some of an app's Lando 3 files with `--file` while others are already Lando 4.
 *
 * Each layout picks the files an app has, the one that names the recipe, and the ones already converted. The
 * rest convert in one command and one after another. Every setting must then work as in a full conversion,
 * have a note at its own key, or have stopped the conversion. The same holds after someone changes an option
 * of the recipe, which only works while the recipe's variants are still there.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type ConfigTranslateDiagnostic,
  ConfigTranslateSourceId,
  LANDOFILE_EDITOR_SCHEMA_URL,
} from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import {
  buildDocumentSetShape,
  lowerV4LayerFragments,
} from "../../src/cli/commands/app-config-translate-document-set.ts";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { convertedFileName, emitConverted, legacyDocumentSet } from "./lando3-corpus-fixture.ts";

type Files = Readonly<Record<string, string>>;
type Path = readonly (string | number)[];

const loader = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
  "lando3",
);
if (loader === undefined) throw new Error("Missing production lando3 translator");
const translator = await loader();

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-layouts-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Every file Lando 3 read from an app, in load order. */
const FILES = [
  ".lando.dist.yml",
  ".lando.recipe.yml",
  ".lando.upstream.yml",
  ".lando.yml",
  ".lando.local.yml",
] as const;
type File = (typeof FILES)[number];
const [DIST, RECIPE, UPSTREAM] = FILES;

/** How every converted file starts. */
const HEADER = `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`;

const tagOf = (file: string) => file.replace(/^\.lando\.?|\.?yml$/gu, "") || "main";

/** One recipe option, other config key, recipe service, companion, event, and task, each naming its file. */
const legacyText = (file: File, recipe: boolean): string => {
  const tag = tagOf(file);
  return `${recipe ? "recipe: drupal11\n" : ""}config: {${recipe ? "via: nginx, " : ""}webroot: ${tag}, drush_uri: "https://${tag}.lndo.site"}
services:
  appserver: {overrides: {environment: {FROM_${tag}: "1"}}}
  appserver_nginx: {overrides: {environment: {EDGE_${tag}: "1"}}}
events: {post-start: [{appserver: echo ${tag}}]}
tooling:
  task-${tag}: {service: appserver, cmd: echo ${tag}}
  phpunit: {description: ${tag}}
`;
};
/** What someone could write in Lando 4 form beside a recipe they have not converted yet. */
const lando4Text = (file: File): string => `services:\n  extra-${tagOf(file)}:\n    type: node:24\n`;

const mapping = (value: unknown): Readonly<Record<string, unknown>> => (isPlainRecord(value) ? value : {});
const at = (value: unknown, path: Path) =>
  path.reduce<unknown>((current, key) => mapping(current)[key], value);

/** Each setting: where Lando 3 wrote it, and where the converted app shows it. */
const settingsOf = (
  file: File,
): readonly { readonly key: Path; readonly now: Path; readonly shared?: true }[] => {
  const tag = tagOf(file);
  return [
    { key: ["config", "webroot"], now: ["services", "appserver", "webroot"], shared: true },
    {
      key: ["config", "drush_uri"],
      now: ["services", "appserver", "environment", "DRUSH_OPTIONS_URI"],
      shared: true,
    },
    { key: ["tooling", "phpunit"], now: ["tooling", "phpunit", "description"], shared: true },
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

type Outcome =
  | { readonly _tag: "converted"; readonly diagnostics: readonly ConfigTranslateDiagnostic[] }
  | { readonly _tag: "refused"; readonly message: string; readonly remediation: string }
  | { readonly _tag: "blocked"; readonly diagnostics: readonly ConfigTranslateDiagnostic[] };

const newApp = async (files: Files): Promise<string> => {
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(join(app, name), text)));
  return app;
};
const readApp = async (app: string): Promise<Files> => {
  const present: Record<string, string> = {};
  for (const name of FILES) {
    const file = Bun.file(join(app, name));
    if (await file.exists()) present[name] = await file.text();
  }
  return present;
};

/** What `lando app:config:translate --from lando3 --write` does to an app, for these `--file` options. */
const translate = async (app: string, selected: readonly string[]): Promise<Outcome> => {
  const everything = legacyDocumentSet(
    Object.entries(await readApp(app)).map(([name, text]) => ({
      sourceId: name,
      name,
      bytes: new TextEncoder().encode(text),
    })),
  );
  const shape = buildDocumentSetShape({
    sourceIds: everything.selectedSourceIds,
    selected,
  });
  const result = await Effect.runPromise(
    lowerV4LayerFragments({
      appRoot: app,
      selectedSourceIds: selected,
      documents: everything.documents,
    }).pipe(
      Effect.flatMap((currentLowerV4Fragments) =>
        translator.translate({
          ...everything,
          ...shape,
          selectedSourceIds: shape.selectedSourceIds.map((id) => ConfigTranslateSourceId.make(id)),
          currentLowerV4Fragments,
        }),
      ),
      Effect.result,
    ),
  );
  if (Result.isFailure(result)) {
    const { message, remediation = "" } = result.failure;
    return { _tag: "refused", message, remediation };
  }
  const { outputs, deletions, diagnostics } = result.success;
  if (diagnostics.some(({ kind }) => kind === "unsupported")) return { _tag: "blocked", diagnostics };
  await Promise.all([
    ...outputs.map(({ targetLayer, fragment }) =>
      Bun.write(
        join(app, convertedFileName(targetLayer)),
        `${HEADER}${Result.getOrThrow(emitConverted(fragment))}`,
      ),
    ),
    ...deletions.map(({ sourceId }) => rm(join(app, sourceId))),
  ]);
  return { _tag: "converted", diagnostics };
};

const load = async (app: string): Promise<unknown> => {
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  return JSON.parse(JSON.stringify(document));
};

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
  Promise.all(CHANGES.map(async (change) => load(await newApp(withOption(files, change)))));

const filesIn = (command: string) => [...command.matchAll(/--file (\S+)/gu)].map(([, file = ""]) => file);

/** The settings of one file under those of another, which win. Lando 3 joined lists. */
const under = (low: unknown, high: unknown): unknown => {
  if (Array.isArray(low) && Array.isArray(high)) return [...low, ...high];
  if (!isPlainRecord(low) || !isPlainRecord(high)) return high ?? low;
  const keys = new Set([...Object.keys(low), ...Object.keys(high)]);
  return Object.fromEntries([...keys].map((key) => [key, under(low[key], high[key])]));
};

/** Do what a refusal says before its command: move the settings it names, without the ones to leave out. */
const moveSettings = async (app: string, remediation: string) => {
  const [, from, to] = /Move the settings from (\S+) to (\S+),/u.exec(remediation) ?? [];
  if (from === undefined || to === undefined) return false;
  const moved: unknown = Bun.YAML.parse(await Bun.file(join(app, from)).text());
  const target = Bun.file(join(app, to));
  const own: unknown = (await target.exists()) ? Bun.YAML.parse(await target.text()) : {};
  const { config, tooling, ...rest } = mapping(moved);
  const { phpunit: _phpunit, ...tasks } = mapping(tooling);
  const { webroot: _webroot, drush_uri: _uri, ...options } = mapping(config);
  const upstream = Bun.file(join(app, UPSTREAM));
  const isSet = to !== UPSTREAM && (await upstream.exists()) && (await upstream.text()).includes("webroot:");
  if (isSet) expect(remediation).toContain(`Leave out any that ${UPSTREAM}`);
  const kept = isSet ? { ...rest, config: options, tooling: tasks } : moved;
  await Bun.write(target, JSON.stringify(under(kept, own)));
  await rm(join(app, from));
  return true;
};

interface Layout {
  readonly files: readonly File[];
  readonly recipe: File;
  readonly converted: readonly File[];
}
const subsets = <A>(items: readonly A[]): readonly (readonly A[])[] =>
  Array.from({ length: 2 ** items.length }, (_, mask) => items.filter((_item, index) => mask & (1 << index)));

const layoutsOf = (files: readonly File[]): readonly Layout[] =>
  files.flatMap((recipe) =>
    subsets(files)
      .filter(({ length }) => length > 0 && length < files.length)
      .filter(
        (converted) =>
          !converted.includes(RECIPE) ||
          // It converts into .lando.dist.yml, so never while that one is still Lando 3 or on its own.
          (converted.includes(recipe) && (converted.includes(DIST) || !files.includes(DIST))),
      )
      .map((converted) => ({ files, recipe, converted })),
  );

const textsOf = ({ files, recipe, converted }: Layout): Files =>
  Object.fromEntries(
    files.map((file) => [
      file,
      converted.includes(file) && !converted.includes(recipe)
        ? lando4Text(file)
        : legacyText(file, file === recipe),
    ]),
  );
const pick = (texts: Files, names: readonly File[]): Files =>
  Object.fromEntries(names.map((name) => [name, texts[name] ?? ""]));

/** A full conversion of these files; several layouts start from or compare with the same one. */
const fullConversions = new Map<
  string,
  Promise<{ readonly files: Files; readonly loaded: readonly unknown[] }>
>();
const convertAll = (texts: Files) => {
  const key = JSON.stringify(texts);
  const known = fullConversions.get(key);
  if (known !== undefined) return known;
  const converting = (async () => {
    const app = await newApp(texts);
    expect(await translate(app, [])).toMatchObject({ _tag: "converted" });
    const files = await readApp(app);
    return { files, loaded: await loadChanged(files) };
  })();
  fullConversions.set(key, converting);
  return converting;
};

/** Convert the files that are left, doing what each refusal says, until everything is Lando 4 or can't be. */
const convertRest = async (app: string, commands: readonly (readonly string[])[]) => {
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const refusals: string[] = [];
  const queue = [...commands];
  let moved = false;
  let byHand = false;
  for (let selected = queue.shift(); selected !== undefined; selected = queue.shift()) {
    const present = await readApp(app);
    const left = selected.filter((file) => present[file]?.startsWith(HEADER) === false);
    if (left.length === 0) continue;
    const outcome = await translate(app, left);
    if (outcome._tag === "converted") {
      diagnostics.push(...outcome.diagnostics);
      continue;
    }
    if (outcome._tag === "blocked") return { blocked: outcome.diagnostics, diagnostics, moved, byHand };
    const { message, remediation } = outcome;
    expect(refusals).not.toContain(message);
    refusals.push(message);
    moved = (await moveSettings(app, remediation)) || moved;
    if (/by hand/u.test(remediation)) {
      // Nothing after it converts before that, so only its own recipe ends the conversion here.
      byHand = true;
      if (mapping(Bun.YAML.parse((await readApp(app))[RECIPE] ?? "")).recipe !== undefined) break;
      await rm(join(app, RECIPE));
    }
    const next = filesIn(remediation);
    if (next.length > 0) queue.unshift(next);
  }
  return { diagnostics, moved, byHand };
};

/** The settings that neither work as in a full conversion nor have a note. */
const lostSettings = async (layout: Layout, oneByOne: boolean): Promise<readonly unknown[]> => {
  const { files, converted, recipe } = layout;
  const texts = textsOf(layout);
  const { loaded: expected } = await convertAll(texts);
  const established = pick(texts, converted);
  const rest = files.filter((file) => !converted.includes(file));
  const app = await newApp({
    ...(converted.includes(recipe) ? (await convertAll(established)).files : established),
    ...pick(texts, rest),
  });
  const result = await convertRest(app, oneByOne ? rest.map((file) => [file]) : [rest]);
  if (result.blocked !== undefined) return [{ blocked: result.blocked }];
  const { diagnostics, moved, byHand } = result;
  if (byHand && recipe === RECIPE) {
    expect((await readApp(app))[RECIPE]).toBe(texts[RECIPE]);
    return [];
  }
  const loaded = await loadChanged(await readApp(app));
  const legacy = files.filter((file) => texts[file] !== lando4Text(file) && !(byHand && file === RECIPE));
  const names = (app: unknown) =>
    ["services", "tooling"].map((section) => Object.keys(mapping(at(app, [section]))).toSorted());
  const missing = CHANGES.flatMap((change, position) =>
    byHand || Bun.deepEquals(names(loaded[position]), names(expected[position]))
      ? []
      : [{ change, names: names(loaded[position]), wanted: names(expected[position]) }],
  );
  const lost = CHANGES.flatMap((change, position) =>
    legacy.flatMap((file, index) =>
      settingsOf(file).flatMap(({ key, now: path, shared }) => {
        // Of a value every file sets, only the last one can work.
        if (shared === true && index < legacy.length - 1) return [];
        const [value, wanted] = [at(loaded[position], path), at(expected[position], path)];
        if (Bun.deepEquals(value, wanted)) return [];
        if (Array.isArray(value) && Array.isArray(wanted)) {
          const ran = (steps: readonly unknown[]) => steps.map((step) => String(at(step, ["cmd"])));
          // This file's own step has to run, and after the ones it ran after, unless the file itself moved.
          const before = ran(wanted).slice(0, ran(wanted).indexOf(`echo ${tagOf(file)}`));
          const own = ran(value).indexOf(`echo ${tagOf(file)}`);
          if (own >= 0 && (moved || before.every((step) => ran(value).indexOf(step) < own))) return [];
        }
        const isNoted = diagnostics.some(
          ({ kind, keyPath, sourceId }) =>
            (kind === "dropped" || kind === "needs-review") &&
            key.every((part, depth) => keyPath[depth] === part) &&
            (moved || rest.includes(file) ? moved || sourceId === file : true),
        );
        return isNoted ? [] : [{ change, file, key: key.join("."), value, wanted }];
      }),
    ),
  );
  return [...missing, ...lost];
};

// Four files repeat what three show. All five can also leave .lando.recipe.yml nowhere to go, and an odd number
// of converted ones covers that and every order.
const cases = subsets(FILES)
  .filter(({ length }) => length > 1 && length !== 4)
  .map((files) => ({
    label: files.join(", "),
    layouts: layoutsOf(files).filter(({ converted }) => files.length < 5 || converted.length % 2 === 1),
  }));
test.each(cases)(
  "no setting is lost however far an app with $label has been converted",
  async ({ layouts }) => {
    const lost: unknown[] = [];
    for (const layout of layouts)
      for (const oneByOne of layout.files.length - layout.converted.length > 1 ? [false, true] : [false]) {
        const settings = await lostSettings(layout, oneByOne);
        if (settings.length > 0) lost.push({ ...layout, oneByOne, settings });
      }
    expect(lost).toEqual([]);
  },
  60_000,
);
