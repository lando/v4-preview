"""Shared normalizer and result-combination logic for the parity ladder.

The normalizer replaces only three classes of variation between reference and
candidate oracle output:

* host roots: literal preimages substituted with configured tokens;
* timestamps: values of the ``resolvedAt`` and ``timestamp`` fields when they
  are ISO-8601 strings or ``{"epochMilliseconds": number}`` objects;
* certificate digests: a 64-hex value under ``sourceIdentity`` (the
  certificate mount digest) or under key names starting ``certificate`` and
  ending ``Digest``.

Everything else, including owner keys, content digests, provenance hashes,
UUIDs and arbitrary ISO-looking text in other fields, is preserved verbatim.
"""

import hashlib
import json
import re

TIMESTAMP_KEYS = {"resolvedAt", "timestamp"}
CERTIFICATE_KEY = "sourceIdentity"
CERTIFICATE_DIGEST_KEYS = {"certificateDigest", "certificateSourceIdentity"}
HEX64 = re.compile(r"^[0-9a-fA-F]{64}$")
ISO8601 = re.compile(
    r"^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})$"
)


def _replace_roots(text, roots):
    # Longest literal first so nested roots (app under home) win.
    for old, new in sorted(roots, key=lambda item: len(item[0]), reverse=True):
        if old:
            text = text.replace(old, new)
    return text


def _certificate_key_is_digest(key):
    return key == CERTIFICATE_KEY or key in CERTIFICATE_DIGEST_KEYS


def normalize(value, roots=()):
    """Return a copy of JSON-compatible ``value`` with only documented classes hidden.

    ``roots`` is an iterable of ``(literal, token)`` pairs.
    """
    roots = list(roots)

    def walk(node, key=None):
        if isinstance(node, dict):
            out = {}
            for k, v in node.items():
                if k in TIMESTAMP_KEYS and _is_timestamp(v):
                    out[k] = "<TIMESTAMP>"
                elif _certificate_key_is_digest(k) and isinstance(v, str) and HEX64.fullmatch(v):
                    out[k] = "<CERTIFICATE_DIGEST>"
                else:
                    out[k] = walk(v, k)
            return out
        if isinstance(node, list):
            return [walk(item, key) for item in node]
        if isinstance(node, str):
            return _replace_roots(node, roots)
        return node

    return walk(value)


def _is_timestamp(value):
    if isinstance(value, str) and ISO8601.fullmatch(value):
        return True
    if isinstance(value, dict) and set(value) == {"epochMilliseconds"} and isinstance(
        value["epochMilliseconds"], (int, float)
    ) and not isinstance(value["epochMilliseconds"], bool):
        return True
    return False


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def fingerprint(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def differences(expected, actual, path="", out=None, limit=50):
    """Return JSON-path differences, preserving list indexes and type changes."""
    if out is None:
        out = []
    if len(out) >= limit:
        return out
    if isinstance(expected, dict) and isinstance(actual, dict):
        for key in sorted(set(expected) | set(actual)):
            child = f"{path}.{key}" if path else str(key)
            if key not in expected:
                out.append({"path": child, "expected": "<absent>", "actual": actual[key]})
            elif key not in actual:
                out.append({"path": child, "expected": expected[key], "actual": "<absent>"})
            else:
                differences(expected[key], actual[key], child, out, limit)
            if len(out) >= limit:
                break
        return out
    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            out.append({"path": f"{path}.length", "expected": len(expected), "actual": len(actual)})
        for index in range(min(len(expected), len(actual))):
            differences(expected[index], actual[index], f"{path}[{index}]", out, limit)
            if len(out) >= limit:
                break
        return out
    if expected != actual:
        out.append({"path": path or "$", "expected": expected, "actual": actual})
    return out


def compare(expected, actual, roots=(), limit=50):
    """Compare two oracle documents after normalization.

    Returns a stage-result entry: status is ``equal`` or ``different``.
    """
    left = normalize(expected, roots)
    right = normalize(actual, roots)
    if canonical(left) == canonical(right):
        return {"status": "equal", "normalized_sha256": fingerprint(left)}
    return {
        "status": "different",
        "normalized_sha256": fingerprint(left),
        "actual_sha256": fingerprint(right),
        "differences": differences(left, right, limit=limit),
    }


STAGES = ("document", "plan", "requests", "lifecycle")
STAGE_STATUSES = {"equal", "different", "absent", "error", "skipped"}


def result_document(stage, entries, candidate=None):
    if stage not in STAGES:
        raise ValueError(f"unknown stage {stage!r}")
    if not isinstance(entries, dict):
        raise ValueError("entries must be a mapping")
    for name, entry in entries.items():
        status = entry.get("status") if isinstance(entry, dict) else None
        if status not in STAGE_STATUSES:
            raise ValueError(f"entry {name} has invalid status {status!r}")
    return {"schema": 1, "stage": stage, "candidate": candidate or {}, "entries": entries}


def merge_entries(apps, stage_entries):
    """Combine per-stage entry maps into per-app ladder rows.

    ``apps`` is the corpus app list (dicts with ``name`` and ``kind``).
    ``stage_entries`` maps stage -> entry dict (or None when the stage has no
    adapter/result).  Furthest stage advances while each stage is ``equal``.
    """
    rows = {}
    for app in apps:
        name = app["name"]
        stages = {}
        furthest = "none"
        advancing = True
        for stage in STAGES:
            entries = stage_entries.get(stage)
            entry = (entries or {}).get(name)
            if entry is None:
                status = "absent"
                detail = "no entry"
            else:
                status = entry.get("status", "absent")
                detail = entry.get("detail")
            stages[stage] = {"status": status, **({"detail": detail} if detail else {})}
            if advancing and status == "equal":
                furthest = stage
            else:
                advancing = False
        rows[name] = {
            "kind": app.get("kind", "fixture"),
            "stages": stages,
            "furthest": furthest,
        }
    return rows


def summarize(apps, rows):
    summary = {
        "apps": len(apps),
        "stage_status": {stage: {status: 0 for status in sorted(STAGE_STATUSES)} for stage in STAGES},
        "furthest": {name: 0 for name in ("none", *STAGES)},
    }
    for row in rows.values():
        for stage in STAGES:
            status = row["stages"][stage]["status"]
            summary["stage_status"][stage][status] += 1
        summary["furthest"][row["furthest"]] += 1
    return summary
