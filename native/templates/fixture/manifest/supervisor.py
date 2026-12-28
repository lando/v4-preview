"""One disposable namespace, fixed children, private pipe per invocation."""
from hashlib import sha256
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import time


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def compact(value):
    return json.dumps(value, separators=(",", ":")).encode("ascii")


def preflight(disabled):
    require(os.getpid() == 1 and os.getcwd() == "/tmp" and not os.listdir("."), "private PID and workdir")
    synthetic = ("/verify", "/synthetic.py", "/replies.json")
    if disabled:
        require(all(not Path(path).exists() for path in synthetic), "synthetic mounts")
    targets = ("/disabled",) if disabled else synthetic
    for mount in ("/", "/tmp", *targets):
        require(os.statvfs(mount).f_flag & os.ST_RDONLY, "read-only mount required")
    require(not Path("/home").exists() and not Path("/workspace").exists(), "unexpected root")
    require(all(line.split(":")[0].strip() == "lo" for line in
                Path("/proc/net/dev").read_text().splitlines()[2:]), "network interface")
    require(len(Path("/proc/net/route").read_text().splitlines()) <= 1, "network route")
    require(int(Path("/proc/self/status").read_text().split("CapEff:")[1].splitlines()[0], 16) == 0,
            "effective capabilities")
    if disabled:
        return
    require(sha256(Path("/synthetic.py").read_bytes()).hexdigest() ==
            "09159c95fa3a748886de92c54dec950fd328097c39013e45efe7fda91390c350", "synthetic fixture drift")


class Refused(Exception):
    pass


def exchange(argv, data, limit, seconds=3, *, expected_stderr=b""):
    """Read both streams to EOF within independent caps and one wall deadline."""
    end = time.monotonic() + seconds
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          close_fds=True, env={}, bufsize=0) as child, selectors.DefaultSelector() as poll:
        try:
            streams = {child.stdout: bytearray(), child.stderr: bytearray()}
            for pipe in streams:
                poll.register(pipe, selectors.EVENT_READ)
            os.set_blocking(child.stdin.fileno(), False)
            poll.register(child.stdin, selectors.EVENT_WRITE)
            while poll.get_map():
                events = poll.select(max(0, end - time.monotonic()))
                if not events or time.monotonic() >= end:
                    raise Refused("timeout")
                for key, _ in events:
                    pipe = key.fileobj
                    if pipe is child.stdin:
                        try:
                            data = data[os.write(key.fd, data):]
                        except BrokenPipeError:
                            # The disabled host exits before reading any input.
                            if argv != ["/disabled"]:
                                raise Refused("closed") from None
                            data = b""
                        if not data:
                            poll.unregister(pipe)
                            pipe.close()
                        continue
                    cap = limit if pipe is child.stdout else 512
                    result = streams[pipe]
                    chunk = os.read(key.fd, cap + 1 - len(result))
                    if not chunk:
                        poll.unregister(pipe)
                    result.extend(chunk)
                    if len(result) > cap:
                        raise Refused("overflow")
            code = child.wait(timeout=max(0, end - time.monotonic()))
            if streams[child.stderr] != expected_stderr:
                raise Refused("diagnostic")
            return code, bytes(streams[child.stdout])
        except subprocess.TimeoutExpired:
            raise Refused("timeout") from None
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def propose(answers, mode="enabled"):
    require(0 < len(answers) <= 1024, "answer size")
    command = ["/usr/bin/python3", "-I", "-B", "-S", "/synthetic.py", mode]
    code, out = exchange(command, answers, 4096, 0.25 if mode == "timeout" else 3)
    if code != 0:
        raise Refused("exit")
    if not out.isascii():
        raise Refused("encoding")
    if not out.endswith(b"\n") or out.count(b"\n") != 1:
        raise Refused("framing")
    return out


def validate(answers, plan, reply, refusal=None):
    # Preserve the actual line including LF. No parsing or reserialization
    # of its JSON fields before the Blood validator checks canonical bytes.
    request = compact(dict(answers=answers.decode("ascii"), plan=plan, proposal=reply.decode("ascii")))
    require(len(request) <= 8192, "probe size")
    code, output = exchange(["/verify"], request, 1024)
    expected = dict(fixtureOnly=True, applyEnabled=False)
    if refusal:
        expected["error"] = refusal
    else:
        expected["receipt"] = dict(path="plugin.yaml", action="render", mode="0644",
                                   replaced=False, existed=False, digest=plan["digest"],
                                   byteLength=plan["byteLength"])
    require(code == int(bool(refusal)) and output == compact(expected) + b"\n", "receipt mismatch")


def main():
    require(sys.argv[1:] in ([], ["--sdk-disabled"]), "unsupported mode")
    disabled = bool(sys.argv[1:])
    preflight(disabled)
    plans = sys.stdin.buffer.read(16385)
    require(sha256(plans).hexdigest() ==
            "0632dbca26f7cf497c1e0778566148e0dd4a97c56b39e6e4f4652a22f00ead55", "plan drift")
    cases = json.loads(plans)
    require(len(cases) == 11, "incomplete test matrix")
    if disabled:
        inputs = [b"", b"{}", b"x" * 1025]
        inputs.extend(case["answers"].encode("ascii") + suffix
                      for case in cases for suffix in (b"", b"\n"))
        for data in inputs:
            result = exchange(["/disabled"], data, 4096, expected_stderr=b"SelectionRefused\n")
            require(result == (2, b""), "unexpected disabled SDK result")
        require(not os.listdir("."), "unexpected file")
        print(f"Compiled SDK empty selection: {len(inputs)} refusals, no proposals")
        return
    require(sha256(Path("/replies.json").read_bytes()).hexdigest() ==
            "e5a705eda987e1d71e1c16978392cdb7449ab938f9b13bef9691f820e5ad6647", "reply table drift")
    base = {}
    for case in cases:
        answers = case["answers"].encode("ascii")
        plan = dict(answersDigest=sha256(answers).hexdigest(), digest=case["digest"],
                    byteLength=case["byteLength"])
        first = propose(answers)
        validate(answers, plan, first)
        second = propose(answers + b"\n")
        require(second == first, "answer LF changed proposal")
        validate(answers + b"\n", plan, second)
        parsed = json.loads(answers)
        if parsed["package"] == "@acme/lando-plugin-parity":
            base[parsed["variant"]] = answers, plan, first
    require(len(base) == 8, "missing base variant")
    for source, (_, _, reply) in base.items():
        for target, (answers, plan, _) in base.items():
            if target != source:
                validate(answers, plan, reply, "Invalid.Binding")
    # A single valid JSON line with a leading space must arrive unchanged.
    answers, plan, _ = base["bare"]
    validate(answers, plan, propose(answers, "spacing"), "Invalid.Input")
    failures = {
        "non-ascii": "encoding", "early-close": "closed",
        "disabled": "exit", "timeout": "timeout", "overflow": "overflow",
        "diagnostic": "overflow", "truncated": "framing", "two-lines": "framing",
        "empty": "framing", "stderr": "diagnostic", "nonzero": "exit",
    }
    for mode, reason in failures.items():
        try:
            if mode == "early-close":
                # Exceed pipe capacity to force a pending write at child exit.
                exchange(["/usr/bin/python3", "-I", "-B", "-S", "/synthetic.py", mode],
                         b"x" * 2097152, 4096)
            else:
                propose(answers, mode)
        except Refused as error:
            require(error.args == (reason,), "unexpected failure reason")
        else:
            raise RuntimeError("accepted failed response")
    require(not os.listdir("."), "unexpected file")
    print("Synthetic child only: 22 receipts, 56 replay refusals, 1 canonicality refusal, 11 process and framing refusals")


if __name__ == "__main__":
    main()
