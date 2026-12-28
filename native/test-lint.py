"""Exercise redirected JSON lint against isolated, declarative apps."""
import argparse
import runpy
from pathlib import Path

check = runpy.run_path(str(Path(__file__).with_name("test-authored.py")))["check"]
APP = "name: lint-sample\n"
WEB = APP + "primary: web\nservices:\n  web:\n    type: node:22\n"
CLI = ["app:config:lint", "--format=json"]
EXAMPLES = [
    APP,
    "name: project-map-key\n",
    APP + "services:\n  db: {type: postgres}\n  ui: {type: adminer}\n",
    WEB + "    logging: {driver: passthrough}\n",
    WEB + "    routes: [{hostname: app.lint-sample.lndo.site, scheme: both}]\n",
    WEB + '    environment: {APP_ENV: dev, "0": zero-key}\ntooling:\n  test: {service: web, cmds: [echo hello, echo world]}\n',
    WEB + "    packageCache: True\n",
]
REFUSED = [
    {".lando.yml": APP + "services:\n  ui: {type: adminer}\n"},
    {".lando.yml": APP + "services:\n  ui: {type: adminer}\n  a: {type: postgres}\n  b: {type: postgres}\n"},
    {".lando.yml": WEB + "    environment: {TOKEN: synthetic-never-print-375}\n"},
    {".lando.yml": WEB, ".lando.local.yml": APP},
    {".lando.yml": WEB, ".lando.ts": "throw new Error('never')"},
    {".lando.yml": WEB, ".env": "TOKEN=synthetic-never-print-375"},
    {".lando.yml": WEB + "tooling:\n  start: {service: web, cmd: echo shadowed}\n"},
    {".lando.yml": WEB + "tooling:\n  other: {service: nowhere, cmd: echo wrong}\n"},
    {".lando.yml": WEB.replace("node:22", "unknown")},
    {".lando.yml": APP + "primary: absent\n"},
    {".lando.yml": "name: sample-api-key\n"},
    {".lando.yml": "name: sample-key-other\n"},
    {".lando.yml": "name: global\n"},
    {".lando.yml": APP + "includes: [./external.yml]\n"},
    {".lando.yml": APP + "lando: '>=4'\n"},
    {".lando.yml": APP + "recipe: foo\n"},
    {".lando.yml": "name: [\n"},
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    for index, files in enumerate(REFUSED):
        error = check(files, CLI)
        if error:
            raise SystemExit(f"lint refusal {index}: {error}")
    print(f"Lint refusals {len(REFUSED)}/{len(REFUSED)}")
    if options.baseline:
        reference = options.baseline.resolve(strict=True)
        for index, content in enumerate(EXAMPLES):
            code = int("packageCache: True" in content)
            error = check({".lando.yml": content}, CLI, reference, code)
            if error:
                raise SystemExit(f"lint comparison {index}: {error}")
        print(f"Lint reference comparisons {len(EXAMPLES)}/{len(EXAMPLES)}")
    else:
        print(f"Skipped {len(EXAMPLES)} lint comparisons (no --baseline)")


if __name__ == "__main__":
    main()
