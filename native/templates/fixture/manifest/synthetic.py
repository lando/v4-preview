"""Fixed reply double. No SDK, plugin discovery or executable inputs."""
import json
from pathlib import Path
import sys
import time


def main(mode):
    if mode == "early-close":
        return 2
    data = sys.stdin.buffer.read(1025)
    if mode == "non-ascii":
        sys.stdout.buffer.write(b"\xff\n")
        return 0
    if mode == "disabled":
        return 2
    if mode == "timeout":
        time.sleep(10)
        return 0
    if mode == "overflow":
        sys.stdout.buffer.write(b"x" * 4097)
        return 0
    if mode == "diagnostic":
        sys.stderr.buffer.write(b"x" * 513)
        return 0
    answers = data.removesuffix(b"\n")
    replies = json.loads(Path("/replies.json").read_bytes())
    reply = replies.get(answers.decode("ascii"))
    if reply is None or len(data) > 1024:
        return 2
    if mode == "truncated":
        reply = reply[:-1]
    elif mode == "spacing":
        reply = " " + reply
    elif mode == "two-lines":
        reply += reply
    elif mode == "empty":
        return 0
    elif mode == "stderr":
        sys.stderr.write("fixture\n")
    elif mode not in ("enabled", "nonzero"):
        return 2
    sys.stdout.buffer.write(reply.encode("ascii"))
    return 2 if mode == "nonzero" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
