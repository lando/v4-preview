"""Shared helpers for ladder stage adapters."""

import hashlib
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ACCEPTANCE = HERE.parent
REPO = ACCEPTANCE.parents[1]
sys.path.insert(0, str(ACCEPTANCE))

import ladder_lib  # noqa: E402

HOST = {"os": "linux", "user": "aaron", "uid": "1000", "gid": "1000", "home": "/home/aaron", "arch": "x64"}
FIXED_TIME = "2026-01-01T00:00:00.000Z"
REFUSAL_TAGS = {
    "Unsupported",
    "NotPorted",
    "NativeUnsupportedError",
    "LandofileTypeScriptUnsupportedError",
    "LandofileRemoteIncludeUnsupportedError",
}


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_corpus(path):
    corpus_path = Path(path).resolve()
    if corpus_path.is_dir():
        corpus_path = corpus_path / "corpus.json"
    return json.loads(corpus_path.read_text()), corpus_path


def load_reference(app):
    return json.loads(Path(app["reference"]).read_text())


def base_env(app):
    return {
        "HOME": app.get("home", "/tmp"),
        "PATH": "/usr/bin:/bin",
        "LANDO_TELEMETRY": "0",
    }


def parse_error(text):
    text = text.strip()
    if not text:
        return {}
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        for line in reversed(text.splitlines()):
            line = line.strip()
            if not line:
                continue
            try:
                value = json.loads(line)
                break
            except json.JSONDecodeError:
                continue
        else:
            return {"message": text[:500]}
    if isinstance(value, str):
        return {"tag": value}
    if isinstance(value, dict):
        err = value.get("error") if isinstance(value.get("error"), dict) else value
        tag = err.get("_tag") or err.get("tag")
        message = err.get("message") or ""
        path = err.get("path")
        return {
            "tag": tag,
            "message": message,
            "path": path if isinstance(path, (str, list)) else None,
            "raw": value,
        }
    return {"message": text[:500]}


def refusal_detail(error):
    """Return a short refusal description when the error refuses a feature by name."""
    if not isinstance(error, dict):
        return None
    tag = error.get("tag") or ""
    message = error.get("message") or ""
    path = error.get("path")
    text = message.lower()
    explicit = (
        tag in REFUSAL_TAGS
        or "unsupported" in tag.lower()
        or "notported" in tag.lower()
        or "not supported" in text
        or "unsupported" in text
        or "not implemented" in text
        or "not ported" in text
    )
    if not explicit:
        return None
    name = ""
    if path:
        name = "/".join(str(part) for part in path) if isinstance(path, list) else str(path)
    parts = []
    if tag:
        parts.append(str(tag))
    if name:
        parts.append(f"path={name}")
    if message:
        parts.append(str(message))
    if not parts:
        return None
    return ": ".join(parts)


def entry_for(status, classification, detail=None, **extra):
    entry = {"status": status, "classification": classification}
    if detail:
        entry["detail"] = detail[:1000]
    entry.update(extra)
    return entry


def candidate_info(binary):
    path = Path(binary).resolve()
    if not path.is_file():
        return {"binary": str(path), "sha256": None}
    return {"binary": str(path), "sha256": sha256(path)}


def write_result(out, stage, candidate, entries):
    doc = {"schema": 1, "stage": stage, "candidate": candidate, "entries": entries}
    doc = ladder_lib.result_document(stage, entries, candidate)
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(doc, indent=2) + "\n")


def compare_document(expected, actual, app):
    return ladder_lib.compare(expected, actual, app.get("root_tokens", []))


def project_files(root):
    files = {}
    for name in ("package.json", ".yarnrc.yml", ".nvmrc", "composer.json"):
        path = Path(root) / name
        if path.is_file():
            data = path.read_bytes()
            files[name] = {
                "present": True,
                "text": data.decode("utf-8", "replace"),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
    return files


def error_tag(ref_error):
    if not isinstance(ref_error, dict):
        return None
    return ref_error.get("_tag") or ref_error.get("tag")
