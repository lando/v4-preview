# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B native/provider/runtime/test-request-trace.py
"""Wire identity contract, independent of either provider implementation."""

from base64 import b64encode
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from request_attribution import Attribution, PhaseAttribution
from request_compare import compare_phases
from request_engine import Engine
from request_trace import Json, Request, Symbols, container_id, normalize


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


def compare_writes_and_reads() -> None:
    create = post("/v1.43/networks/create", {"Name": "fixture"})
    read: Request = {"method": "GET", "path": "/v1.43/info", "query": "", "bodyBase64": "", "serviceNs": 20}
    with TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "docker.json").write_text('{"id":"fixture","services":{}}')
        ref, native = (root / f"docker-{side}.json" for side in ("reference", "native"))
        success = {"exit": 0, "stdout": "", "stderr": "", "unhandled": []}
        ref.write_text(json.dumps({**success, "requests": [read, create]}))
        native.write_text(json.dumps({**success, "requests": [read, read, create]}))

        outcomes, reads = compare_phases(root, "docker", ["apply", "stop"])

        assert outcomes == {"docker": "identical", "docker-stop": "not-recordable"}
        assert reads["docker"] == {
            "reference": {"counts": {"GET /info": 1}, "serviceNs": {"GET /info": 20}},
            "native": {"counts": {"GET /info": 2}, "serviceNs": {"GET /info": 40}},
        }
        native.write_text(json.dumps({**success, "exit": 1, "requests": [read, create]}))
        assert compare_phases(root, "docker", ["apply"])[0] == {"docker": "applied/refusal"}


def records_network_attachment() -> None:
    with TemporaryDirectory() as directory, Engine(str(Path(directory) / "engine.sock")) as engine:
        network = engine.request("POST", "/v1.43/networks/create", b'{"Name":"shared"}')
        network_id = json.loads(network.body)["Id"]
        engine.request("POST", "/v1.43/containers/create?name=web", b"{}")
        path = f"/v1.43/networks/{network_id}"

        attached = engine.request(
            "POST", f"{path}/connect", b'{"Container":"web","EndpointConfig":{"Aliases":["web.internal"]}}',
        )

        assert attached.status == 200
        inspect = json.loads(engine.request("GET", "/v1.43/containers/web/json", b"").body)
        assert inspect["NetworkSettings"]["Networks"] == {
            "shared": {"NetworkID": network_id, "Aliases": ["web.internal"]},
        }
        engine.request("POST", f"{path}/disconnect", b'{"Container":"web"}')
        inspect = json.loads(engine.request("GET", "/v1.43/containers/web/json", b"").body)
        assert inspect["NetworkSettings"]["Networks"] == {}


def reports_container_mounts() -> None:
    body = {"HostConfig": {
        "Binds": ["/host/helper:/run/lando/helper:ro", "/host/app:/app", "data:/var/lib:rw"],
        "Mounts": [{"Type": "bind", "Source": "/host/ca.pem", "Target": "/etc/ca.pem", "ReadOnly": True}],
    }}
    with TemporaryDirectory() as directory, Engine(str(Path(directory) / "engine.sock")) as engine:
        engine.request("POST", "/v1.43/containers/create?name=web", json.dumps(body).encode())

        inspect = json.loads(engine.request("GET", "/v1.43/containers/web/json", b"").body)

        assert inspect["Mounts"] == [
            {"Type": "bind", "Source": "/host/helper", "Destination": "/run/lando/helper", "RW": False},
            {"Type": "bind", "Source": "/host/app", "Destination": "/app", "RW": True},
            {"Type": "volume", "Name": "data", "Source": "/engine/volumes/data/_data",
             "Destination": "/var/lib", "RW": True},
            {"Type": "bind", "Source": "/host/ca.pem", "Destination": "/etc/ca.pem", "RW": False},
        ]


def attributes_safeguards_without_hiding_other_changes() -> None:
    create = {**post("/v1.43/containers/create", {}), "query": "name=web"}
    volume = volumes(
        "e4000000-0000-4000-8000-000000000001",
        "e4000000-0000-4000-8000-000000000002",
        "e4000000-0000-4000-8000-000000000003",
    )[0]
    observed: Request = {"method": "GET", "path": "/v1.43/volumes/one", "query": "", "bodyBase64": ""}
    start_by_name = post("/v1.43/containers/web/start", None)
    container = container_id("web", 1)
    start_by_id = post(f"/v1.43/containers/{container}/start", None)
    bridge = post("/v1.43/networks/create", {"Name": "shared"})
    bridge_id = sha256(b"shared").hexdigest()
    attach_by_name = post("/v1.43/networks/shared/connect", {"Container": container})
    attach_by_id = post(f"/v1.43/networks/{bridge_id}/connect", {"Container": "web"})
    phases = PhaseAttribution()
    assert phases.compare([bridge, create, volume], [bridge, create, volume], {}) == Attribution(0, 0, 0, 0, {})
    assert phases.compare([volume, start_by_name], [observed, start_by_id], {}) == Attribution(1, 1, 0, 0, {})
    assert phases.compare([attach_by_id], [attach_by_name], {}) == Attribution(
        1, 0, 1, 1, {"network address differs": 1},
    )
    assert phases.compare([start_by_name], [{**start_by_id, "query": "unexpected=1"}], {}) == Attribution(
        0, 0, 1, 1, {"reference: POST /containers/{target}/start": 1, "native: POST /containers/{target}/start": 1},
    )
    changed_volume = post("/v1.43/volumes/create", {
        "Name": "one", "Labels": {"dev.lando.volume-instance": "e4000000-0000-4000-8000-000000000001", "owner": "other"},
    })
    assert phases.compare([changed_volume], [observed], {}) == Attribution(
        0, 0, 1, 0, {"reference: POST /volumes/create": 1},
    )

    other = {**post("/v1.43/containers/create", {}), "query": "name=db"}
    stops = [post(f"/v1.43/containers/{container_id(name, 1)}/stop", None) for name in ("web", "db")]
    phases = PhaseAttribution()
    assert not phases.compare([create, other], [create, other], {}).order_only
    assert phases.compare(stops, stops[::-1], {}).order_only
    assert not phases.compare(stops, [stops[1], stops[1]], {}).order_only
    assert not phases.compare(stops, stops[:1], {}).order_only
    symbols, swapped = Symbols(), Symbols()
    normalize([create, other], {}, symbols)
    normalize([other, create], {}, swapped)
    assert normalize(stops, {}, symbols) == normalize(stops, {}, swapped) != normalize(stops[::-1], {}, swapped)
    again = post(f"/v1.43/containers/{container_id('web', 2)}/start", None)
    recreated, stale = Symbols(), Symbols()
    assert normalize([create, create, again], {}, recreated) != normalize([create, create, start_by_id], {}, stale)
    phases = PhaseAttribution()
    assert phases.compare([create, start_by_name], [create, start_by_id], {}) == Attribution(1, 0, 0, 0, {})
    assert phases.compare([create, start_by_name], [create, again], {}) == Attribution(1, 0, 0, 0, {})
    changed = {**post("/v1.43/containers/create", {"Image": "other"}), "query": "name=db"}
    assert not phases.compare([create, other], [changed, create], {}).order_only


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
    def remove_network(name: str) -> Request:
        identifier = sha256(name.encode()).hexdigest()
        return {**post(f"/v1.44/networks/{identifier}", None), "method": "DELETE"}

    bridges = [post("/v1.44/networks/create", {"Name": name}) for name in ("app", "shared")]
    used_shared = post("/v1.44/networks/" + sha256(b"shared").hexdigest() + "/connect", {"Container": first})
    with_connect, without_connect = Symbols(), Symbols()
    normalize([*bridges, used_shared], {}, with_connect)
    normalize(bridges, {}, without_connect)
    assert normalize([remove_network("app")], {}, with_connect) == normalize(
        [remove_network("app")], {}, without_connect,
    )
    assert normalize([remove_network("app")], {}, with_connect) != normalize(
        [remove_network("shared")], {}, without_connect,
    )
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
    def supervised(nonce: str, *command: str) -> Request:
        return post("/v1.44/containers/web/exec", {"Cmd": ["/helper", "exec-run", "--nonce", nonce, "--", *command]})

    assert normalize([supervised("a" * 32, "true")], {}) == normalize([supervised("b" * 32, "true")], {})
    assert normalize([supervised("a" * 32, "true")], {}) != normalize([supervised("a" * 32, "false")], {})
    assert normalize([supervised("a" * 31, "true")], {}).invalid
    compare_writes_and_reads()
    records_network_attachment()
    reports_container_mounts()
    attributes_safeguards_without_hiding_other_changes()
    print("Wire identity normalization preserves format, identity reuse and request order")


if __name__ == "__main__":
    main()
