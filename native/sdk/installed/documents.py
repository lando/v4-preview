"""Exercise ambiguous JSON at the compiled synthetic bridge boundary."""
from collections import Counter
import json
import subprocess

from comparison import SCOPES, _observation, _wire


def _escaped(key):
    return f'"\\u{ord(key[0]):04x}{key[1:]}"'


def _duplicates(value, path):
    """Emit valid JSON with exactly one duplicated member, at every depth."""
    if isinstance(value, dict):
        fields = [json.dumps(k) + ": " + json.dumps(v) for k, v in value.items()]
        for i, (key, item) in enumerate(value.items()):
            literal = json.dumps(key)
            left = "{" + "".join(field + ", " for field in fields[:i])
            right = "".join(", " + field for field in fields[i + 1:]) + "}"
            for encoding, first, second in (("literal", literal, literal),
                                            ("escaped-last", literal, _escaped(key)),
                                            ("escaped-first", _escaped(key), literal)):
                for variant, other in (("same", item), ("different", "conflict")):
                    pair = first + ": " + json.dumps(item) + ", " + second + ": " + json.dumps(other)
                    yield f"{path}.{key}/{encoding}/{variant}", left + pair + right
            for name, nested in _duplicates(item, f"{path}.{key}"):
                yield name, left + literal + ": " + nested + right
    elif isinstance(value, list):
        for i, item in enumerate(value):
            for name, nested in _duplicates(item, f"{path}[{i}]"):
                parts = list(map(json.dumps, value))
                parts[i] = nested
                yield name, "[" + ", ".join(parts) + "]"


def _broken(raw):
    yield "truncated", raw[:-1]
    yield "trailing-comma", raw[:-1] + ",}"
    yield "extra-document", raw + " {}"
    yield "trailing-data", raw + "x"
    yield "nul", raw + "\0"
    yield "missing-comma", raw.replace(", ", " ", 1)
    yield "comment", raw + " /* comment */"
    yield "bad-escape", raw.replace('"', r'"\q', 1)
    yield "wrong-type", "[]"


def check_documents(root, binary, roots):
    sources = [_observation(scope, roots[scope], "Run fx:dump." if scope == "app" else None,
                            claims={"aliases": [], "hidden": False, "topLevelAlias": False})
               for scope in SCOPES]
    request = {"sources": sources}
    app = sources[-1]
    package = app["packages"][0]
    counts = Counter()
    failures = []

    def check(group, label, payload, valid=False):
        args = [binary, "__internal:complete", "1", "bash", "1", "lando", "fx:"]
        result = subprocess.run(args, input=payload, cwd=root, env={}, capture_output=True, timeout=5)
        expected = (0, b"lando-completion 1 none\nfx:dump\tRun fx:dump.\n") if valid else (1, b"")
        if (result.returncode, result.stdout) != expected or result.stderr:
            failures.append((group, label, result.returncode, result.stdout[:80], result.stderr[:80]))
        counts[group] += 1

    check("controls", "ordinary", _wire(request), True)
    check("controls", "reordered", _wire({"sources": sources[::-1]}), True)
    for label, obj, key in (("registry", app, "registry"), ("package", package, "body")):
        raw = obj[key]
        for name, data in _duplicates(json.loads(raw), label):
            obj[key] = data
            check("duplicates", name, _wire(request))
        for name, data in _broken(raw):
            obj[key] = data
            check("malformed", label + "/" + name, _wire(request))
        obj[key] = raw + " \r\n\t"
        check("controls", label + "/whitespace", _wire(request), True)
        obj[key] = raw.replace('"name"', _escaped("name"))
        check("controls", label + "/escaped", _wire(request), True)
        obj[key] = raw
    for name, data in _duplicates(request, "observations"):
        check("outer", name, data.encode())
    for name, data in _broken(json.dumps(request)):
        check("malformed", "observations/" + name, data.encode())
    for mask in range(7):
        partial = [s for i, s in enumerate(sources) if mask & (1 << i)]
        check("incomplete", f"mask-{mask}", _wire({"sources": partial}))
    for field in app:
        partial = {k: v for k, v in app.items() if k != field}
        check("incomplete", field, _wire({"sources": [*sources[:2], partial]}))
    for field, value in (("packages", []), ("registry", "{}"), ("registry", "")):
        partial = {**app, field: value}
        check("incomplete", field + "-empty", _wire({"sources": [*sources[:2], partial]}))
    # An invalid empty layer cannot be ignored in favor of a valid app.
    for raw in ("", "null", "[]", "{", "{,}", "{} {}", "{}x"):
        first = {**sources[0], "registry": raw}
        check("malformed", "system/" + raw, _wire({"sources": [first, *sources[1:]]}))
    if counts != dict(controls=6, duplicates=108, outer=90, malformed=34, incomplete=14):
        raise AssertionError(counts)
    if failures:
        raise AssertionError((counts, len(failures), failures[:12]))
    print("Compiled document checks", dict(counts))
