"""Exercise shipped CLI provider selection without an engine or host roots."""
import json
import socket
import subprocess
import sys
import tempfile
from pathlib import Path


def main(binary: Path) -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        app = root / "app"
        app.mkdir()
        config = root / "home/.config/lando"
        config.mkdir(parents=True)
        (config / "config.yml").write_text("defaultProvider: missing-default\n")
        missing = root / "missing.sock"
        stopped = root / "stopped.sock"
        landofile = app / ".lando.yml"
        compose = 'name: provider-check\nservices: {web: {type: compose, image: "alpine:3.20"}}\n'
        cases = (
            ("config", "", "", missing, "NoProviderInstalledError", "missing-default"),
            ("environment", "", "missing-env", missing, "NoProviderInstalledError", "missing-env"),
            ("environment over config", "", " docker ", missing, "ProviderUnavailableError", "docker"),
            ("Landofile over environment", "docker", "missing-env", missing, "ProviderUnavailableError", "docker"),
            ("stopped Docker", "docker", "missing-env", stopped, "ProviderUnavailableError", "docker"),
            ("managed bundle absent", "lando", "missing-env", missing, "ProviderUnavailableError", "lando"),
        )
        with socket.socket(socket.AF_UNIX) as not_listening:
            not_listening.bind(str(stopped))
            for label, authored, env, endpoint, tag, selected in cases:
                landofile.write_text(compose + (f"provider: {authored}\n" if authored else ""))
                invocation = subprocess.run(
                    [str(binary), "start", "--format=json"], cwd=app, capture_output=True, text=True,
                    timeout=20, env={
                        "HOME": str(root / "home"), "PATH": "/usr/bin:/bin", "TERM": "dumb",
                        "LANDO_TELEMETRY": "0", "LANDO_PROVIDER": env, "DOCKER_HOST": f"unix://{endpoint}",
                    },
                )
                assert invocation.returncode == 1, (label, invocation)
                result = json.loads(invocation.stdout.splitlines()[-1])["envelope"]
                error = result["error"]
                assert error["_tag"] == tag, (label, error)
                if tag == "NoProviderInstalledError":
                    assert selected in error["message"], (label, error)
                elif selected == "docker":
                    assert error["providerId"] == selected, (label, error)
                    assert error["cause"]["kind"] == "connect", (label, error)
                else:
                    assert error["providerId"] == selected and error["operation"] == "setup", (label, error)
            node = "name: provider-check\nservices:\n  web:\n    type: node:lts\n"
            approvals = (
                (node + "    secrets: [npmrc]\nsecrets:\n  npmrc:\n    content: 'auth=${secret:WIRE_FIXTURE_TOKEN}'\n",
                 ["secrets", "npmrc", "content"]),
                (node + 'tooling:\n  deploy:\n    service: web\n    cmd: "test -n \'${secret:DEPLOY_TOKEN}\'"\n',
                 ["tooling", "deploy", "cmd"]),
            )
            for landofile_text, expected_path in approvals:
                landofile.write_text(landofile_text)
                invocation = subprocess.run(
                    [str(binary), "start", "--format=json"], cwd=app, capture_output=True, text=True,
                    timeout=20, env={
                        "HOME": str(root / "home"), "PATH": "/usr/bin:/bin", "TERM": "dumb",
                        "LANDO_TELEMETRY": "0", "LANDO_PROVIDER": "docker", "DOCKER_HOST": f"unix://{missing}",
                    },
                )
                error = json.loads(invocation.stdout.splitlines()[-1])["envelope"]["error"]
                assert invocation.returncode == 1 and error["_tag"] == "HostApprovalRequiredError", error
                assert [(item["kind"], item["path"]) for item in error["items"]] == [
                    ("secret-reference", expected_path)
                ], error
        print("Shipped provider selection and absent/stopped Docker diagnostics passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
