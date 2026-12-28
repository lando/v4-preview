"""Pin the inert template inputs and the recipe sources they were captured from."""
from hashlib import sha256
import json
from pathlib import Path
import re

from catalog import read

ASSETS = Path(__file__).parent / "recipes"
PINS = {
    "mean": "d78a009dd26243f143cc66989142822d2fbef2c53b0715b094ff3df2725afb28",
    "node-postgres": "3f381f3bc205298158f49d12f107cfb5ac35248a8ec14f62c635c545659c0567",
    "rails": "0c63851131f66e13982b259a27f0a68f114bdd9c95b8b53fb8a90dbacc72e720",
}


def recipe_data(root, item):
    name = item["id"]
    builtin = root / "core/src/recipes/builtin"
    inputs = [builtin / name / "source.ts", builtin / "source-web.ts",
              builtin / name / "scaffold.ts", builtin / "scaffold-assets.ts"]
    if name != "rails":
        inputs.append(builtin / "node-welcome.ts")
        inputs.extend(sorted((root / "container-runtime/src").glob("http-status-*.ts")))
    source = [read(path) for path in inputs]
    config = read(ASSETS / f"{name}.yml.tmpl")
    if name == "node-postgres":
        item["assets"] = {key: read(ASSETS / key) for key in ("package.json.tmpl", "server.js.tmpl")}
    pin = sha256(json.dumps([item, config, source], sort_keys=True).encode()).hexdigest()
    if pin != PINS.get(name):
        raise ValueError(f"Review {name} scaffold, producer identity and input changes ({pin})")
    # These recipe declarations each carry a single literal message.
    message, = re.findall(r'text: ("[^"]+")', source[0])
    return config, json.loads(message)


def recipe_questions(name):
    # Projections from the pinned source-web and Rails recipe option definitions.
    def select(key, message, choices):
        return dict(name=key, type="select", message=message, default=choices[0],
                    validate={"valueType": "choice"}, choices=choices, flag=key, address=key)
    if name == "rails":
        return [select("database", "Database", ["postgres", "sqlite"])]
    if name == "mean":
        return [select("node", "Node version", ["lts", "22", "24", "26"]),
                dict(name="redis", type="confirm", message="Add a Redis cache service?", default=False,
                     validate={"valueType": "boolean"}, flag="redis", address="redis")]
    return []
