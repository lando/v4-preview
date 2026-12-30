"""Changes to the global Landofile are saved whole, or not at all."""
import json
import os
import signal
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from fixtures import environment

SET = ("global:config:set", "name", "mine", "--format=json")
HOOK = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int fsync(int fd) {
    struct stat st;
    const char *fault = getenv("CONFIG_TEST_FAULT");
    const char *file = getenv("CONFIG_TEST_FILE");
    if (fault && file && !fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_size >= 11) {
        if (!strcmp(fault, "kill")) raise(SIGKILL);
        int always = !strcmp(fault, "always");
        if (always || access("raced", F_OK)) {
            int other = open(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0644);
            int mark = open("raced", O_WRONLY | O_CREAT, 0600);
            if (other < 0 || mark < 0 || write(other, "#\n", 2) != 2) _exit(125);
            close(other);
            close(mark);
        }
    }
    return ((int (*)(int))dlsym(RTLD_NEXT, "fsync"))(fd);
}
"""


class Case:
    def __init__(self, native, directory, text=None):
        self.native, self.root = native, Path(directory)
        self.app = self.root / "app"
        self.app.mkdir()
        self.env = environment(directory)
        self.folder = Path(self.env["LANDO_USER_DATA_ROOT"]) / "global"
        self.file = self.folder / ".lando.yml"
        if text is not None:
            self.folder.mkdir(parents=True, exist_ok=True)
            self.file.write_text(text)

    def run(self, *args, umask=0o022, **env):
        ran = subprocess.run([self.native, *args], cwd=self.app, env=self.env | env, stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=30, umask=umask)
        return ran.returncode, json.loads(ran.stdout) if ran.stdout.startswith(b"{") else ran.stdout.decode()

    def staged(self):
        return [p.name for p in self.folder.iterdir() if p.name not in (".lando.yml", ".lando.dist.yml")]


def main(native):
    with TemporaryDirectory(prefix="lando-global-config-", dir="/tmp") as directory:
        base = Path(directory)

        def case(name, text=None):
            (base / name).mkdir()
            return Case(native, base / name, text)

        for umask in (0o002, 0o022):
            new = case(f"new-{umask:o}")
            code, reply = new.run(*SET, umask=umask)
            assert code == 0 and reply["result"]["changed"] is True, reply
            assert new.file.read_text() == "name: mine\n"
            assert new.file.stat().st_mode & 0o777 == 0o644 and new.folder.stat().st_mode & 0o777 == 0o755
            new.file.chmod(0o640)
            assert new.run("global:config:set", "name", "again", umask=umask)[0] == 0
            assert new.file.stat().st_mode & 0o777 == 0o640

        dry = case("dry")
        code, reply = dry.run(*SET, "--dry-run")
        assert code == 0 and reply["result"]["dryRun"] is True and not dry.folder.exists()

        link = case("link", "name: global\n")
        target = link.root / "real.yml"
        link.file.rename(target)
        link.file.symlink_to(target)
        for args in (SET, ("global:config:unset", "name", "--format=json"),
                     ("global:config:edit", "--editor=/bin/true", "--format=json")):
            code, reply = link.run(*args)
            assert code == 1 and reply["error"]["_tag"] == "NotImplementedError", reply
        assert link.file.is_symlink() and target.read_text() == "name: global\n"

        locked = case("locked", "name: global\n")
        locked.folder.chmod(0o555)
        code, reply = locked.run(*SET)
        locked.folder.chmod(0o755)
        assert code == 1 and reply["error"]["message"] == f"Failed to write {locked.file}", reply
        assert locked.file.read_text() == "name: global\n" and locked.staged() == []

        for text in ("services: [\n", "name: global\nname: twice\n"):
            broken = case(f"broken-{len(text)}", text)
            code, reply = broken.run(*SET)
            assert code == 1 and reply["error"]["_tag"] == "LandofileParseError", reply
            assert broken.file.read_text() == text

        late = case("late", "name: global\n")
        code, reply = late.run(*SET, "--json=nope")
        assert code == 1 and reply["error"]["_tag"] == "JsonProjectionError", reply
        assert late.file.read_text() == "name: global\n"

        hook = base / "hook.so"
        subprocess.run(["cc", "-shared", "-fPIC", "-x", "c", "-", "-o", hook], input=HOOK.encode(), check=True)

        def fault(which, name):
            one = case(name, "name: global\n")
            return one, one.run(*SET, LD_PRELOAD=str(hook), CONFIG_TEST_FAULT=which, CONFIG_TEST_FILE=str(one.file))

        killed, (code, _) = fault("kill", "killed")
        assert code == -signal.SIGKILL and killed.file.read_text() == "name: global\n"
        assert killed.run(*SET)[0] == 0 and killed.file.read_text() == "name: mine\n"

        raced, (code, reply) = fault("once", "raced")
        assert (raced.app / "raced").exists()
        assert code == 0 and raced.file.read_text() == "name: mine\n#\n", reply

        always, (code, reply) = fault("always", "always")
        assert code == 1 and reply["error"]["_tag"] == "ConfigWriteConflictError", reply
        assert always.file.read_text().startswith("name: global\n#\n") and always.staged() == []

        edit = case("edit", "name: global\n")
        editor = edit.root / "editor"
        editor.write_text(f'#!/bin/sh\necho "# theirs" >> "{edit.file}"\necho "name: mine" > "$1"\n')
        editor.chmod(0o700)
        code, reply = edit.run("global:config:edit", f"--editor={editor}", "--format=json")
        assert code == 1 and reply["error"]["_tag"] == "ConfigWriteConflictError", reply
        kept = Path(reply["error"]["recoveryFile"])
        assert kept.read_text() == "name: mine\n" and kept.stat().st_mode & 0o777 == 0o600
        assert kept.parent.stat().st_mode & 0o777 == 0o700
        assert edit.file.read_text() == "name: global\n# theirs\n"
    print("Global Landofile writes keep modes, links, competing edits and interrupted files")


if __name__ == "__main__":
    os.umask(0o022)
    main(Path(sys.argv[1]).resolve(strict=True))
