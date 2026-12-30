#!/usr/bin/env python3
"""Generate deterministic route-plan envelopes for the native router differential proof."""
import argparse
import hashlib
import json
import random
from pathlib import Path

DEFAULT_SEED = 20261230
HOSTS = [
    "app.example.test", "lndo.test", "*.a.api.example.test", "x1.lndo.web.test",
    "api.my-app.lndo.site", "*.lndo.a.test", "web.lndo.a.test", "a.b.c.lndo.site",
]
ROOTS = ["/srv/app", "/srv/app", "/home/ü/x y", '/a"b', "/srv/a.b"]
SERVICES = ["web", "api", "db1", "my-svc"]
PREFIXES = [None, "/", "/api", "/a/b/", "/a b", "/ü", '/a"b', "/a`b", "/%20", "/v1"]
HEADERS = ["X-Test", "X-A-1", "Content-Type", "host", "X-Req"]
VALUES = ["v", "1.0", "a,b", "a: b", "line\nbreak", "{{ z }}", '"dq"', "a\\b", "~", "false", "@at"]


def filter_case(rng):
    kind = rng.choice(["stripPrefix", "addPrefix", "requestHeader", "responseHeader", "redirect"])
    if kind in ("stripPrefix", "addPrefix"):
        return {"kind": kind, "prefix": rng.choice(["/v1", "/%20", "/\"q\"", "/a b", "/a/b"])}
    if kind in ("requestHeader", "responseHeader"):
        return {"kind": kind, "header": rng.choice(HEADERS), "value": rng.choice(VALUES)}
    out = {"kind": "redirect", "to": rng.choice(["https://x.test/a", "https://x.test/?a=1&b=$2", "/rel", "https://é.test"])}
    choice = rng.randrange(3)
    if choice == 1:
        out["permanent"] = True
    elif choice == 2:
        out["permanent"] = False
    return out


def route_case(rng, index):
    host = rng.choice(HOSTS)
    if rng.random() < 0.25:
        host = f"*.{rng.choice(['web', 'api', 'x1'])}.{rng.choice(['lndo.site', 'example.test'])}"
    scheme = rng.choice(["http", "https", "both"])
    service = rng.choice(SERVICES)
    route = {
        "priority": rng.randrange(2, 131076),
        "hostname": host,
        "scheme": scheme,
        "service": service,
        "backend": {
            "service": service,
            "protocol": rng.choice(["http", "https"]),
            "port": rng.randrange(1, 65536),
        },
    }
    prefix = rng.choice(PREFIXES)
    if prefix is not None:
        route["pathPrefix"] = prefix
    if rng.random() < 0.4:
        route["backend"]["host"] = rng.choice(["edge.example.test", "web.app.internal", "a{{{b}}}"])
    filters = [filter_case(rng) for _ in range(rng.randrange(0, 5))]
    if filters:
        route["filters"] = filters
    return route


def envelope(seed, index):
    rng = random.Random(f"{seed}:{index}")
    ident = f"fuzz{index}"
    root = rng.choice(ROOTS)
    owner_key = hashlib.sha256(("owner\0" + root).encode()).hexdigest()
    routes = [route_case(rng, i) for i in range(rng.randrange(0, 8))]
    plan = {
        "valueModel": 1,
        "id": ident,
        "name": ident,
        "slug": ident,
        "root": root,
        "identity": {"appRoot": root, "ownerKey": owner_key},
        "provider": "lando",
        "services": {},
        "routes": routes,
        "stores": [],
        "fileSync": [],
        "metadata": {"resolvedAt": {"epochMilliseconds": 0}, "source": "router-fuzz", "runtime": 4},
        "extensions": {},
        "events": {},
    }
    case = {"key": f"fuzz-{index}", "id": ident, "plan": plan}
    if rng.random() < 0.15:
        case["tlsFiles"] = {
            "certFile": "/etc/traefik/dynamic/certs/fuzz.crt",
            "keyFile": "/etc/traefik/dynamic/certs/fuzz.key",
        }
        case["generation"] = hashlib.sha256(f"gen:{index}".encode()).hexdigest()
    return case


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--count", type=int, default=600)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    cases = [envelope(args.seed, i) for i in range(args.count)]
    Path(args.out).write_text(json.dumps(cases, ensure_ascii=False, separators=(",", ":")))
    print(f"generated {len(cases)} cases (seed {args.seed})")


if __name__ == "__main__":
    main()
