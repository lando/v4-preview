"""Offline CLI for disposable provider response verification and PE cross-linking."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
TRIPLE = "x86_64-pc-windows-msvc"
PIN = "956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362"
SOURCES = ["adapter.c", "framing.c", "api.c", "http.c", "llhttp.c"]


def prepare(root, archive, windows):
    lib = root / "provider"
    app = root / "pipecheck"
    lib.mkdir()
    app.mkdir()
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != PIN:
            raise SystemExit("Expected pinned llhttp 9.5.0 release archive")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as release:
            for member in ("include/llhttp.h", "src/llhttp.c", "src/api.c", "src/http.c"):
                data = release.extractfile("llhttp-release-v9.5.0/" + member).read()
                (lib / Path(member).name).write_bytes(data)
    for source in (HERE.parent / "lib").glob("*.blood"):
        if source.name != "package.blood":
            shutil.copyfile(source, lib / source.name)
    sources = SOURCES + (["pipe.c"] if windows else [])
    for source in ["adapter.c", "framing.c", "framing.h"] + (["pipe.c"] if windows else []):
        shutil.copyfile(HERE / source, lib / source)
    shutil.copyfile(HERE / "main.blood", app / "main.blood")
    (root / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["provider", "pipecheck"] }\n')
    (app / "package.blood").write_text('''Package {
    name: "pipecheck"
    entry: "pipecheck.main"
    caps: []
    deps: [Dep { name: "provider", allow_ffi: true }]
}
''')
    files = ", ".join(f'"{s}"' for s in sources)
    libs = '"bcrypt"' if windows else ''
    (lib / "package.blood").write_text('''Package {
    name: "provider"
    ffi: Ffi {
        symbols: ["lando_provider_get_v2", "lando_provider_get_until", "lando_provider_monotonic_ms", "lando_provider_checkpoint"]
        common: Link { c_sources: [%s], libs: [%s] }
    }
}
''' % (files, libs))


def run(root, args):
    def command(*argv):
        subprocess.run(argv, cwd=root, check=True, timeout=180)

    is_win = platform.system() == "Windows"
    if is_win and (platform.machine().lower() != "amd64" or args.cross):
        raise SystemExit("Use native Windows x64 or cross-link from Linux")
    if not is_win and platform.system() != "Linux":
        raise SystemExit("Use Linux for portable checks")
    if not subprocess.check_output(["blood", "--version"], text=True).startswith("blood 0.0.26 "):
        raise SystemExit("Expected Blood 0.0.26")
    prepare(root, args.archive, is_win or args.cross)
    lib = root / "provider"
    parser_test = root / ("framing.exe" if is_win else "framing")
    command("clang", "-std=c11", "-I", lib, HERE / "framing_test.c",
            *(lib / name for name in SOURCES if name != "adapter.c"), "-o", parser_test)
    subprocess.run([parser_test], cwd=root, timeout=15, check=True)
    print("PASS host HTTP framing")

    build = ["blood", "--frozen", "build", "pipecheck.main", "--release", "--offline"]
    if args.cross:
        command(*build, "--target", TRIPLE, "--emit", "ir", "-o", "ir")
        shards = sorted((root / "ir").glob("*.ll"))
        if not shards or any(f'target triple = "{TRIPLE}"'.encode() not in s.read_bytes() for s in shards):
            raise SystemExit("Missing Windows x64 IR")
        command("clang", "--target=x86_64-w64-windows-gnu", "-Wno-override-module", "-c", *shards)
        objects = sorted(root.glob("*.o")) + sorted(root.glob("*.obj"))
        if len(objects) != len(shards):
            raise SystemExit("Missing COFF objects")
        zig = json.loads(subprocess.check_output(["zig", "env"]))
        if zig["version"] != "0.14.1":
            raise SystemExit("Expected Zig 0.14.1")
        defs = Path(zig["lib_dir"]) / "libc/mingw/lib-common/api-ms-win-core-synch-l1-2-0.def"
        command("zig", "dlltool", "-m", "i386:x86-64", "-d", defs, "-l", "synch.lib")
        command("zig", "cc", "-target", "x86_64-windows-gnu", "-Os", "-s",
                *objects, *sorted((root / "provider").glob("*.c")), "-lbcrypt", "synch.lib", "-o", "contract.exe")
        exe = root / "contract.exe"
        header = subprocess.check_output(["objdump", "-f", exe], text=True)
        imports = subprocess.check_output(["objdump", "-p", exe], text=True)
        if "pei-x86-64" not in header or not all(symbol in imports for symbol in
                ("CreateNamedPipeA", "CancelIoEx", "ReadFile", "WriteFile", "BCryptGenRandom")):
            raise SystemExit("Unexpected PE target or missing Win32 imports")
        print(len(shards), "Blood shards, x64 PE")
        for line in imports.splitlines():
            if "DLL Name:" in line:
                print(line.strip())
        print("Cross-link only. No Windows execution.")
    else:
        command("blood", "--frozen", "check")
        command("blood", "lint")
        exe = root / ("contract.exe" if is_win else "contract")
        command(*build, "-o", exe)
        subprocess.run([exe], cwd=root, timeout=20, check=True)
        print("PASS", "native Windows named pipe" if is_win else "Linux memory only")
    print(exe.name, exe.stat().st_size, hashlib.sha256(exe.read_bytes()).hexdigest())


if __name__ == "__main__":
    os.environ.update(BLOOD_TOOLCHAIN="local", BLOOD_OFFLINE="1")
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("--cross", action="store_true")
    with tempfile.TemporaryDirectory(prefix="pipe check ") as directory:
        run(Path(directory), parser.parse_args())
