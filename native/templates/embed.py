"""Emit Blood literals for the offline catalog and reviewed declarations."""
import json

from catalog import ROOT, generate, RENDER_PINS
from recipes import PINS, recipe_data, recipe_questions


def wire(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def literal(value):
    # Raw literals cannot interpolate dollar signs or reinterpret escapes.
    if '"####' in value or '\0' in value or '\r' in value:
        raise ValueError("Unsupported raw literal")
    return 'r####"' + value + '"####'


def emit(name, value):
    print(f'fn {name}() -> str {{ {literal(value)} }}')


def projection(item, *keys):
    return {key: item[key] for key in keys}


catalog = generate()
print("namespace templates")
recipes = [projection(r, "id", "title", "description") for r in catalog["recipes"]]
width = max(len(r["id"]) for r in recipes)
emit("recipes_json", wire({"recipes": recipes}))
emit("recipes_text", "\n".join([f"Bundled recipes ({len(recipes)}):"] +
     [f'{r["id"]:<{width}}  {r["title"]}' for r in recipes]))
uses = {"new": "new project", "existing": "add to a project", "either": "new project or add to one"}
listed = [projection(t, "id", "title", "target") for t in catalog["templates"]]
emit("templates_json", wire({"templates": listed}))
emit("templates_text", "\n".join(f'{t["id"]}  {t["title"]}  {uses[t["target"]]}' for t in listed))

supported = RENDER_PINS.keys() | PINS.keys()
for item in catalog["templates"]:
    if item["id"] not in supported:
        continue
    name = item["id"].replace("-", "_")
    meta = projection(item, "id", "version", "title", "description")
    emit(name + "_meta", wire(meta))
    questions = [dict(q, address=q["name"], flag=q["name"]) for q in item.get("questions", [])]
    messages = []
    if item["id"] in PINS:
        config, message = recipe_data(ROOT, item)
        emit(name + "_config", config)
        questions = recipe_questions(item["id"])
        messages.append(message)
    steps = item["steps"]
    describe = dict(status="described", template=meta, target=item["target"],
                    questions=questions, values={}, steps=steps,
                    approval=dict(requirement="exempt", trustReasons=[], items=[]),
                    source=dict(kind="bundled"))
    use = f'new project (lando create {item["id"]} <folder>)'
    if "addTo" in item:
        describe["addTo"] = item["addTo"]
        use += f' or add to a project (lando create {item["id"]} --add)'
    emit(name + "_description", wire(describe))
    lines = [f'{item["title"]} ({item["id"]} {item["version"]})', item["description"],
             "Source: bundled template", "Use: " + use]
    if "addTo" in item:
        lines.append("Adds to: a folder chosen when you run it (preview it with --dry-run)")
    lines.append("Approval: exempt")
    for q in questions:
        default = str(q["default"]).lower()
        if "{{" in default:
            default = "chosen when you run it"
        lines.append(f'--{q["flag"]} ({q["type"]})  {q["message"]} (default: {default})')
    progress = []
    for i, step in enumerate(steps, 1):
        kind = next(k for k in ("files", "message", "lando") if k in step)
        key = step.get("id", str(i))
        lines.append(f"Step {key}: {kind}")
        progress.append(dict(id=key, kind=kind, status="STATUS"))
    emit(name + "_help", "\n".join(lines))
    emit(name + "_steps", wire(progress))
    messages += [s["message"] for s in steps if "message" in s]
    emit(name + "_messages", wire(messages))
    emit(name + "_notes", "".join("\n" + msg for msg in messages))
    print(f'fn {name}_assets() -> Vec<Asset> {{ [')
    for path, body in sorted(item["assets"].items()):
        print(f'    Asset {{ path: {literal(path)}, content: {literal(body)} }},')
    print('] }')

for field in ("meta", "description", "help", "steps", "messages", "notes", "assets", "config"):
    keys = PINS.keys() if field == "config" else supported
    kind, fallback = ("Vec<Asset>", "[]") if field == "assets" else ("str", '""')
    print(f'fn template_{field}(id: str) -> {kind} {{ match id {{')
    for key in sorted(keys):
        print(f'    "{key}" => {key.replace("-", "_")}_{field}(),')
    print(f'    _ => {fallback},')
    print('} }')
