"""Inspect a single verified Mutagen host archive on stdin without unpacking it."""

import gzip
import io
import re
import stat
import struct
import sys
import tarfile
import zipfile
import zlib

kind, cli, input_limit, expanded_limit, *agents = sys.argv[1:]
input_limit, expanded_limit = int(input_limit), int(expanded_limit)
bundle = "mutagen-agents.tar.gz"

def require(condition, message):
    if not condition:
        raise ValueError(message)

def member_name(name, seen):
    require(re.fullmatch(r"[a-zA-Z0-9_.-]+", name) and name not in (".", ".."),
            "Expected a flat archive layout")
    require(name not in seen, f"Duplicate member: {name}")
    seen.add(name)

def inspect_tar(compressed, required, exact=False):
    seen, nested = set(), None
    with gzip.GzipFile(fileobj=compressed) as data:
        while True:
            header = data.read(512)
            if header == bytes(512):
                break
            entry = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
            # The runtime's TAR selector reads the raw name and octal size fields.
            require(re.fullmatch(rb" *[0-7]+[\0 ]*", header[124:136]) and
                    header[:100].split(b"\0", 1)[0] == entry.name.encode("ascii"),
                    "Unsupported TAR name or size field")
            member_name(entry.name, seen)
            require(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not entry.linkname and entry.size > 0,
                    f"Expected a nonempty regular member: {entry.name}")
            require(data.tell() + entry.size <= expanded_limit, "TAR expanded size exceeds the limit")
            if entry.name == bundle and exact:
                nested = data.read(entry.size)
                require(len(nested) == entry.size, "Truncated TAR agent bundle")
            else:
                data.seek(entry.size, io.SEEK_CUR)
            padding = (-entry.size) % 512
            require(data.read(padding) == bytes(padding), "Invalid TAR member padding")
        # Require both end-of-archive blocks and allow only zero record padding.
        trailer_size = 512
        while chunk := data.read(65536):
            trailer_size += len(chunk)
            require(data.tell() <= expanded_limit and not any(chunk), "Invalid TAR end-of-archive padding")
        require(trailer_size >= 1024 and trailer_size % 512 == 0, "Missing TAR end-of-archive blocks")
    require(required <= seen and (not exact or seen == required), "Unexpected TAR member set")
    return nested

def inspect_zip(raw):
    seen, nested, position = set(), None, 0
    # Bound directory parsing before ZipFile allocates its index. The release
    # ZIP is a single disk with no archive comment or ZIP64 records.
    require(len(raw) >= 22, "Truncated ZIP")
    sig, disk, directory_disk, disk_count, count, directory_size, directory_start, comment = struct.unpack_from(
        "<4s4H2IH", raw, len(raw) - 22)
    require(sig == b"PK\x05\x06" and disk == directory_disk == comment == 0 and
            disk_count == count == 2 and 0 < directory_size <= 1024 ** 2 and
            directory_start + directory_size == len(raw) - 22, "Unexpected ZIP member count or directory")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        members = archive.infolist()
        require(len(members) == 2, "Unexpected ZIP member count")
        require(sum(entry.file_size for entry in members) <= expanded_limit, "ZIP expanded size exceeds the limit")
        for entry in sorted(members, key=lambda entry: entry.header_offset):
            member_name(entry.filename, seen)
            mode = stat.S_IFMT(entry.external_attr >> 16)
            require(entry.orig_filename == entry.filename and mode in (0, stat.S_IFREG) and
                    not entry.external_attr & 0x10 and entry.file_size > 0,
                    f"Expected a nonempty regular member: {entry.filename}")
            # Upstream's ZIP stores sizes in each local header. Validate the
            # same local sequence the provisioner reads against the directory.
            require(entry.header_offset == position and position + 30 <= len(raw), "Invalid ZIP local record")
            sig, flags, method, crc, packed, size, name_len, extra_len = struct.unpack_from(
                "<4s2xHH4xIIIHH", raw, position)
            require(sig == b"PK\x03\x04" and flags == entry.flag_bits and flags & ~0x806 == 0 and
                    method == entry.compress_type and method in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) and
                    (crc, packed, size) == (entry.CRC, entry.compress_size, entry.file_size),
                    "ZIP local record disagrees with central directory")
            require(method != zipfile.ZIP_STORED or packed == size, "Invalid stored ZIP member size")
            position += 30 + name_len + extra_len
            require(raw[entry.header_offset + 30:entry.header_offset + 30 + name_len] == entry.filename.encode("ascii"),
                    "ZIP local filename disagrees with central directory")
            data = memoryview(raw)[position:position + packed]
            position += packed
            # ZipExtFile stops at the declared size. The runtime inflates the entire stream.
            if method == zipfile.ZIP_DEFLATED:
                inflater = zlib.decompressobj(-zlib.MAX_WBITS)
                data = inflater.decompress(data, size + 1)
                require(inflater.eof and not inflater.unused_data, "Invalid ZIP deflate stream")
            require(len(data) == size and zlib.crc32(data) == crc, "ZIP member size or CRC mismatch")
            if entry.filename == bundle:
                nested = bytes(data)
        require(position == directory_start and seen == {cli, bundle}, "Unexpected ZIP layout")
    return nested

try:
    raw = sys.stdin.buffer.read(input_limit + 1)
    require(len(raw) <= input_limit, "Compressed archive exceeds the limit")
    nested = inspect_zip(raw) if kind == "zip" else inspect_tar(io.BytesIO(raw), {cli, bundle}, exact=True)
    del raw
    inspect_tar(io.BytesIO(nested), set(agents))
except (OSError, ValueError, EOFError, tarfile.TarError, zipfile.BadZipFile, struct.error, zlib.error) as error:
    sys.exit(str(error))
