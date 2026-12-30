# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B native/provider/runtime/test-request-trace.py
"""Wire identity contract, independent of either provider implementation."""

from base64 import b64encode
import json

from request_trace import Json, Request, Symbols, normalize


def post(path: str, body: Json) -> Request:
    return {"method": "POST", "path": path, "query": "",
            "bodyBase64": b64encode(json.dumps(body).encode()).decode()}


def volumes(first: str, second: str, repeated: str) -> list[Request]:
    return [
        post("/v1.44/volumes/create", {
            "Name": name, "Labels": {"dev.lando.volume-instance": token, "owner": "shop"},
        })
        for name, token in (("one", first), ("two", second), ("one", repeated))
    ]


def main() -> None:
    one = "e4000000-0000-4000-8000-000000000001"
    two = "e4000000-0000-4000-8000-000000000002"
    three = "e4000000-0000-4000-8000-000000000003"
    original = normalize(volumes(one, two, one), {})
    assert not original.invalid
    assert original == normalize(volumes(three, one, three), {})
    assert original != normalize(volumes(one, two, two), {})
    assert normalize(volumes("not-a-uuid", two, one), {}).invalid
    first = "a" * 64
    second = "b" * 64
    def attach(token: str) -> Request:
        return post("/v1.44/networks/bridge/connect", {"Container": token})

    a = normalize([post(f"/v1.44/containers/{first}/start", None), attach(first)], {})
    b = normalize([post(f"/v1.44/containers/{second}/start", None), attach(second)], {})
    different = normalize([post(f"/v1.44/containers/{second}/start", None), attach(first)], {})
    assert a == b and a != different
    original_order = [attach(first), post(f"/v1.44/containers/{first}/start", None)]
    assert a != normalize(original_order, {})
    first_run, second_run = Symbols(), Symbols()
    assert normalize([attach(first)], {}, first_run) == normalize([attach(second)], {}, second_run)
    assert normalize([attach(first)], {}, first_run) != normalize([attach(first)], {}, second_run)

    def publish(port: str) -> Request:
        request = post("/v1.44/containers/create", {
            "HostConfig": {"PortBindings": {"80/tcp": [{"HostPort": port, "HostIp": "127.0.0.1"}]}},
        })
        return {**request, "query": "name=fixture"}

    dynamic = {"fixture": frozenset({"80/tcp"})}
    assert normalize([publish("30000")], dynamic) == normalize([publish("31000")], dynamic)
    assert normalize([publish("30000")], {}) != normalize([publish("31000")], {})
    assert normalize([publish("65536")], dynamic).invalid
    print("Wire identity normalization preserves format, identity reuse and request order")


if __name__ == "__main__":
    main()
