"""Refresh with PyYAML 6 and the published offline manifest reader. No runtime YAML."""
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
IDS = ("drupal-module", "hugo", "mailpit", "mean", "node-postgres", "plugin", "rails", "redis")


def project(item):
    meta = {key: item[key] for key in ("id", "version", "title", "description")}
    questions = []
    for question in item.get("questions", []):
        fields = ("name", "type", "message", "default", "when", "validate", "choices", "choicesFrom")
        if question.keys() - set(fields):
            raise ValueError("Review new question fields")
        row = {key: question[key] for key in fields if key in question}
        questions.append(dict(row, flag=row["name"], address=row["name"]))
    steps = []
    for step in item["steps"]:
        fields = ("id", "when", "files", "lando", "message")
        if step.keys() - set(fields):
            raise ValueError("Review new step fields")
        steps.append({key: step[key] for key in fields if key in step})
    return dict(template=meta, target=item["target"], add_to=item.get("addTo", ""),
                questions=questions, values=item.get("values", {}), steps=steps, checks=item.get("checks", []))


def refresh():
    sys.path.insert(0, str(HERE / "templates"))
    from catalog import ROOT, children, read, template
    from recipes import PINS, recipe_data, recipe_questions

    # The bundled-only approval description applies to this exact reviewed set.
    paths = children(ROOT / "templates")
    manifests = [read(path / "template.yml") for path in paths]
    digest = hashlib.sha256(json.dumps(manifests).encode()).hexdigest()
    if tuple(path.name for path in paths) != IDS or digest != "1f4efa0264374db1920ec7bb5018c7c2ca84a7c398a78ae4654496511a08b599":
        raise ValueError("Review bundled template metadata and approval policy")
    for path in paths:
        item = template(path)
        row = project(item)
        if item["id"] in PINS:
            recipe_data(ROOT, item)  # Verify the source pins before projecting recipe questions.
            row["questions"] = recipe_questions(item["id"])
        yield row


def emit(out):
    rows = json.loads((HERE / "template_metadata.json").read_text())
    # Exempt approval metadata applies only to the reviewed bundled projection.
    encoded = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
    if hashlib.sha256(encoded).hexdigest() != "db466534b850da80832d9836b0d8b99b759bfea164d1f130d24deafa4ba1eb0e":
        raise ValueError("Review changed bundled template projection")
    if tuple(row["template"]["id"] for row in rows) != IDS:
        raise ValueError("Unexpected bundled template IDs")
    print("fn template_data(id: str) -> str {", file=out)
    for name, row in zip(IDS, rows):
        data = json.dumps(row, ensure_ascii=False, separators=(",", ":"))
        if '"####' in data or not data.isprintable() or any(
            not value.isprintable() for value in strings(row)
        ):
            raise ValueError("Unsafe template metadata")
        print(f'    if id == "{name}" {{ return r####"{data}"#### }}', file=out)
    print('    ""\n}', file=out)


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, (list, dict)):
        for child in value:
            yield from strings(child)
            if isinstance(value, dict):
                yield from strings(value[child])


if __name__ == "__main__":
    print(json.dumps(list(refresh()), ensure_ascii=False, indent=2))
