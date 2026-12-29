"""Check the SDK against registry rows emitted by the pinned TypeScript writer."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile


SDK = Path(__file__).resolve().parents[1]
REVISION = "48d4e918701ed311fcef13826167c09619fdc4f2"
WRITER = """
import { planInstalledPluginRegistryWrite } from "./engine/src/plugins/registry-transitions.ts";
const name = "@example/fx";
const version = "1.0.0";
const path = "/fixture/app/plugins/@example/fx/1.0.0";
const registries = ["latest", version].map(requestedSelector => {
  const plan = planInstalledPluginRegistryWrite({
    operation: "install", entry: { name, version, path, requestedSelector }
  }, undefined);
  if (plan._tag !== "Store") throw new Error("Expected an install write");
  return JSON.stringify({[name]: plan.entry}, null, 2) + "\\n";
});
console.log(JSON.stringify(registries));
"""


def check(source):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True)
    status = subprocess.check_output(["git", "status", "--porcelain"], cwd=source)
    if revision.strip() != REVISION or status:
        raise ValueError("Expected a clean pinned reference checkout")
    raw = subprocess.check_output(["bun", "-"], input=WRITER, cwd=source, text=True)
    registries = json.loads(raw)
    if len(registries) != 2 or any(not isinstance(row, str) for row in registries):
        raise ValueError("Expected two serialized registry documents")

    with tempfile.TemporaryDirectory() as folder:
        stage = Path(folder)
        sdk = stage / "sdk"
        sdk.mkdir()
        for path in SDK.glob("*.blood"):
            shutil.copyfile(path, sdk / path.name)
        (stage / "workspace.blood").write_text(
            'Workspace { toolchain: "0.0.26", members: ["sdk"] }\n'
        )
        literals = ", ".join(json.dumps(row) for row in registries)
        (sdk / "npm_producer_test.blood").write_text(f'''
namespace sdk

test "versioned npm rows from the pinned TypeScript producer" {{
    let root = "/fixture/app/plugins"
    for registry in [{literals}] {{
        let identities = npm_packages(root, registry, [])?
        assert identities.len() == 1
        assert identities[0].scope == "@example"
        assert identities[0].name == "fx"
        assert identities[0].version == "1.0.0"
        let body = r#"{{"name":"@example/fx","version":"1.0.0","landoPlugin":{{"name":"@example/fx","version":"1.0.0","api":4,"entry":"index.js","contributes":{{"commands":[{{"id":"fx:dump","summary":"Inspect fixture."}}]}}}}}}"#
        let app = InstalledSource {{
            scope: "app", root: root.clone(), registry: registry.clone(),
            packages: [InstalledPackage {{ path: "$root/@example/fx/1.0.0", body }}],
        }}
        let observed = discover_npm_for_completion(1, [
            InstalledSource {{ scope: "system", root: "/fixture/system/plugins", registry: "{{}}", packages: [] }},
            InstalledSource {{ scope: "user", root: "/fixture/user/plugins", registry: "{{}}", packages: [] }},
            app,
        ], [], [])?
        assert observed.commands.len() == 1
        assert observed.commands[0].id == "fx:dump"
        assert observed.commands[0].plugin == "@example/fx"
        assert observed.commands[0].provenance == "app"
    }}
}}
''')
        subprocess.run(["blood", "--frozen", "test", "--release"], cwd=stage, check=True)
    print("TypeScript writer records accepted for latest and exact npm selectors")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    check(parser.parse_args().source.resolve(strict=True))
