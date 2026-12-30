"""Generate from a trusted, bootstrapped 48d4e9187 checkout with
python3 recipe_defaults.py CHECKOUT > recipe_defaults.json
Review the result and update the digest before building. No runtime Bun.
"""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

CATALOG = Path(__file__).with_suffix(".json")
INIT_MANIFEST = CATALOG.with_name("recipe_init_manifest.json")
REVIEWED = "cb11f0eac85bc560996823b54272a564b6561f76c57ff051d87b9f30241c1cee"
INIT_REVIEWED = "312b7556c973697555e4211b48c1a83122b509c21e52a34a6b52c21b0a581f53"
IDS = ("node-postgres", "toolbox", "empty", "astro", "sveltekit", "nextjs",
       "lamp", "lemp", "joomla", "drupal", "eleventy", "jekyll", "hugo",
       "wordpress", "bedrock", "laravel", "symfony", "backdrop", "craft",
       "node-api", "mean", "django", "drupal-cms", "drupal-contrib",
       "wordpress-plugin", "fastapi", "rails", "node-ts")
TOKEN = "__NATIVE_NAME__"

# Same bundled resolution and preparation as core/src/recipes/recipe-fixture.ts.
# Keep only output descriptors, except where rendering depends on the app name.
EXTRACT = """
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { BUNDLED_RECIPE_SOURCES } from "./core/src/recipes/builtin/source-catalog.ts";
import { resolveBundledRecipeSource } from "./core/src/recipes/bundled-resolution.ts";
import { compileResolvedRecipe } from "./core/src/recipes/compiled-source.ts";
import { prepareRecipeInit } from "./core/src/recipes/prepared-init.ts";
import { loadRecipeEncoder } from "./core/src/cli/commands/init-preparation.ts";
import { initOptionPrompts } from "./core/src/cli/commands/init-option-answers.ts";
const encoder = await loadRecipeEncoder();
const rows = [];
for (const id of JSON.parse(process.env.IDS)) {
  const source = await Effect.runPromise(resolveBundledRecipeSource(BUNDLED_RECIPE_SOURCES, id));
  const compiled = await Effect.runPromise(compileResolvedRecipe(source));
  if (!compiled.historyEligible) throw Error(id + ": requires non-declarative evaluation");
  if (process.env.INIT === "1") {
    // The recipe-source compiler lowers authored config to a literal tree.
    // Runtime options go in recipe.options; authored variants stay in the file.
    const literal = (node) => {
      switch (node.kind) {
        case "Literal": return;
        case "ObjectLiteral": return node.entries.forEach(({value}) => literal(value));
        case "ArrayLiteral": return node.elements.forEach(literal);
        default: throw Error(id + ": nonliteral recipe snapshot");
      }
    };
    literal(compiled.snapshot.template.expression);
    const appName = "lando-native-name-marker";
    const appRoot = process.env.TMPDIR + "/" + appName;
    const staticEncoder = {
      ...encoder,
      encode: ({ context, fragment }) => encoder.encode({
        context,
        fragment: { ...fragment, recipe: { ...fragment.recipe, options: {} } },
      }),
    };
    const prepared = await Effect.runPromise(
      prepareRecipeInit({compiled, appName, appRoot, answers: {}, encoder: staticEncoder}),
    );
    if (prepared.status !== "ready") throw Error(id + ": missing bundled defaults");
    const options = compiled.snapshot.optionTypes;
    rows.push({id, source: prepared.preview.landofile, options, defaults: compiled.snapshot.defaults,
      prompts: initOptionPrompts(compiled.manifest), messages: compiled.manifest.messages ?? [],
      files: compiled.files.map(({value, content}) => ({
        ...value, content: new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(content),
      })),
    });
    continue;
  }
  for (const appName of ["ocean-blue", "second-fixture-869"]) {
    const appRoot = process.env.TMPDIR + "/" + appName;
    const prepared = await Effect.runPromise(prepareRecipeInit({compiled, appName, appRoot, answers: {}, encoder}));
    if (prepared.status !== "ready" || prepared.conflicts.length || prepared.skippedScaffold.length)
      throw Error(id + ": incomplete preparation");
    const {landofile, outputs, messages} = prepared.preview;
    const files = outputs.map((descriptor, i) => {
      const content = prepared.outputs[i].content;
      const digest = "sha256:" + createHash("sha256").update(content).digest("hex");
      if (descriptor.bytes !== content.length || descriptor.digest !== digest)
        throw Error(id + ": output descriptor mismatch");
      return {...descriptor, content: new TextDecoder("utf-8", {fatal:true}).decode(content)};
    });
    rows.push({id, appName, landofile, files, messages});
  }
}
console.log(JSON.stringify(rows));
"""


def template(value, name):
    if TOKEN in value or value.count(name) != 1:
        raise ValueError("Expected one app name substitution")
    return value.replace(name, TOKEN)


def project(row):
    name = row["appName"]
    main, *outputs = row["files"]
    if (main["destination"] != ".lando.yml" or main["mode"] != 0o644
            or main["content"] != row["landofile"] or f"\nname: {name}\n" not in main["content"]):
        raise ValueError("Expected a plain top-level name in the unredacted Landofile")
    for item in outputs:
        content = item.pop("content")
        if name in content:
            item.update(digest="", bytes=0, content=template(content, name))
    return dict(id=row["id"], landofile=template(main["content"], name),
                outputs=outputs, messages=row["messages"])


def generate(checkout):
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(PATH=os.environ["PATH"], TMPDIR=tmp, HOME=tmp, IDS=json.dumps(IDS))
        rows = json.loads(subprocess.check_output(["bun", "-e", EXTRACT], cwd=checkout, env=env))
    for recipe, left, right in zip(IDS, rows[::2], rows[1::2], strict=True):
        item = project(left)
        if item["id"] != recipe or left["appName"] == right["appName"] or item != project(right):
            raise ValueError(f"Review name-dependent defaults for {recipe}")
        yield item


def init_manifest(checkout):
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        env = dict(PATH=os.environ["PATH"], TMPDIR=tmp, HOME=tmp, IDS=json.dumps(IDS), INIT="1")
        return json.loads(subprocess.check_output(["bun", "-e", EXTRACT], cwd=checkout, env=env))


def emit(out):
    metadata = CATALOG.with_name("recipe_catalog.json").read_text(encoding="utf-8")
    if hashlib.sha256(metadata.encode()).hexdigest() != "1c78522dcc4c47a0ba0b580d9661315b1bfb8caf6efba0f53b733462a5debb11":
        raise ValueError("Review bundled metadata alongside recipe defaults")
    rows = json.loads(CATALOG.read_text(encoding="utf-8"))
    data = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
    if hashlib.sha256(data.encode()).hexdigest() != REVIEWED or '"####' in data:
        raise ValueError("Review changed bundled recipe defaults")
    # Preparation is independent of app preview status. Require one reviewed
    # row and the exact ordered scaffold destinations for every stock ID.
    files = {row["id"]: row["files"] for row in json.loads(metadata)}
    if ([row["id"] for row in rows] != list(IDS) or len(files) != len(IDS)
            or set(IDS) != files.keys()
            or any([item["destination"] for item in row["outputs"]] != files[row["id"]] for row in rows)):
        raise ValueError("Review stock recipe preparation coverage")
    print(f'fn recipe_defaults() -> str {{ r####"{data}"#### }}', file=out)
    raw = INIT_MANIFEST.read_bytes()
    if hashlib.sha256(raw).hexdigest() != INIT_REVIEWED:
        raise ValueError("Review changed bundled init manifests")
    manifests = json.loads(raw)
    data = json.dumps(manifests, ensure_ascii=False, separators=(",", ":"))
    if ([row["id"] for row in manifests] != list(IDS) or '"####' in data
            or any(row["source"].count("\nname: lando-native-name-marker\n") != 1
                   or row["source"].count("\n  options: {}\n") != 1
                   or any(file.get("mode", "0644") != "0644" for file in row["files"])
                   for row in manifests)):
        raise ValueError("Malformed bundled init manifest")
    print(f'fn recipe_init_manifest() -> str {{ r####"{data}"#### }}', file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--init-manifest", action="store_true")
    parser.add_argument("checkout", type=Path)
    args = parser.parse_args()
    rows = init_manifest(args.checkout) if args.init_manifest else list(generate(args.checkout))
    print(json.dumps(rows, ensure_ascii=False, indent=2))
