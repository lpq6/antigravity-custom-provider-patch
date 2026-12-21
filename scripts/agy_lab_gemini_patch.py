"""Apply AGY Lab's Gemini BYOM renderer and executor patches to Antigravity 2.39.0 x64.

This intentionally omits AGY Lab's account-store and history-directory patches. The
existing Antigravity profile and ~/.gemini/antigravity conversation store stay in use.
"""

import argparse
import hashlib
import mmap
import re
import struct
import sys
import zlib
from pathlib import Path

from bundle_gemini_layouts import LAYOUTS, X64
from renderer_gemini import patch_gemini_models
from renderer_roles import patch_source as patch_orchestrator


TARGET = ("win32", "x64", "2.39.0")

# AGY Lab moves the native Gemini SDK's two environment lookups into a private
# namespace.  The Electron host supplies these names when it starts the
# language server, so the vendor executor can use the local REST proxy without
# changing the public Google environment or requiring a Google API key.
ENV_BLOCK_RVA = 0x400
ENV_BLOCK = b"AGY_LAB_GM_KEY\0AGY_LAB_GEMINI_API_URL\0"
ENV_LOADS = (
    (0x34AEB8D, bytes.fromhex("488d058f13ef00bb0e000000e80214c8fc"), b"GEMINI_API_KEY", b"AGY_LAB_GM_KEY"),
    (0x34AF4D3, bytes.fromhex("488d058894f800bb1600000090e8bb0ac8fc"), b"GOOGLE_GEMINI_BASE_URL", b"AGY_LAB_GEMINI_API_URL"),
)


class PEImage:
    def __init__(self, data):
        if len(data) < 0x40 or data[:2] != b"MZ":
            raise ValueError("expected a Windows PE language server")
        pe = struct.unpack_from("<I", data, 0x3C)[0]
        if pe + 24 > len(data) or data[pe:pe + 4] != b"PE\0\0":
            raise ValueError("invalid PE header")
        machine, section_count, _, _, _, optional_size, _ = struct.unpack_from("<HHIIIHH", data, pe + 4)
        if machine != 0x8664:
            raise ValueError("AGY Lab Gemini patch requires Windows x64")
        optional = pe + 24
        if optional + optional_size > len(data) or struct.unpack_from("<H", data, optional)[0] != 0x20B:
            raise ValueError("expected a PE32+ optional header")
        self.data = data
        self.size_of_headers = struct.unpack_from("<I", data, optional + 60)[0]
        self.sections = []
        table = optional + optional_size
        for index in range(section_count):
            offset = table + index * 40
            if offset + 40 > len(data):
                raise ValueError("truncated PE section table")
            name = bytes(data[offset:offset + 8]).split(b"\0", 1)[0].decode("ascii", "replace")
            virtual_size, virtual_address, raw_size, raw_offset = struct.unpack_from("<IIII", data, offset + 8)
            characteristics = struct.unpack_from("<I", data, offset + 36)[0]
            self.sections.append((name, virtual_size, virtual_address, raw_size, raw_offset, characteristics))

    def offset(self, rva, size, executable=False):
        if rva < 0 or size < 0:
            raise ValueError("negative PE address")
        if rva + size <= self.size_of_headers:
            if executable:
                raise ValueError("Gemini code patch unexpectedly targets PE headers")
            return rva
        for _, _, address, raw_size, raw_offset, flags in self.sections:
            if address <= rva and rva + size <= address + raw_size:
                if executable and not (flags & 0x20000000):
                    raise ValueError(f"Gemini code patch at {rva:#x} is not in an executable section")
                result = raw_offset + rva - address
                if result + size > len(self.data):
                    break
                return result
        raise ValueError(f"PE RVA {rva:#x}+{size:#x} is not file-backed")

    def read(self, rva, size, executable=False):
        offset = self.offset(rva, size, executable)
        return bytes(self.data[offset:offset + size])

    def write(self, rva, content, executable=False):
        offset = self.offset(rva, len(content), executable)
        self.data[offset:offset + len(content)] = content


def _renderer_archive(binary):
    matches = list(re.finditer(rb"PK\x03\x04.{26}main\.js", binary, re.S))
    if len(matches) != 1:
        raise ValueError("embedded renderer main.js ZIP entry is not unique")
    local = matches[0].start()
    flags, method = struct.unpack_from("<HH", binary, local + 6)
    crc, size, raw_size = struct.unpack_from("<III", binary, local + 14)
    name_length, extra_length = struct.unpack_from("<HH", binary, local + 26)
    if flags != 0 or method != 8:
        raise ValueError("embedded renderer ZIP layout is unsupported")
    data_start = local + 30 + name_length + extra_length
    central_entries = []
    position = data_start + size
    while True:
        position = binary.find(b"PK\x01\x02", position)
        if position < 0:
            break
        if binary[position + 46:position + 53] == b"main.js":
            if struct.unpack_from("<III", binary, position + 16) == (crc, size, raw_size):
                central_entries.append(position)
        position += 4
    if len(central_entries) != 1:
        raise ValueError("embedded renderer ZIP central entry is not unique")
    central = central_entries[0]
    local_offset = struct.unpack_from("<I", binary, central + 42)[0]
    archive_start = local - local_offset
    end = binary.find(b"PK\x05\x06", central)
    if end < 0 or end + 22 > len(binary):
        raise ValueError("embedded renderer ZIP directory is incomplete")
    central_size, central_offset = struct.unpack_from("<II", binary, end + 12)
    if archive_start < 0 or end - central_size - central_offset != archive_start:
        raise ValueError("embedded renderer ZIP offsets are inconsistent")
    return (local, central, data_start, size), archive_start, end + 22


def _renderer_source(binary):
    _, archive_start, archive_end = _renderer_archive(binary)
    import io
    import zipfile

    with zipfile.ZipFile(io.BytesIO(binary[archive_start:archive_end])) as archive:
        if archive.namelist().count("main.js") != 1:
            raise ValueError("embedded renderer archive must contain one main.js")
        return archive.read("main.js").decode("utf-8")


def _deflate(data, mem_level, boundaries=()):
    compressor = zlib.compressobj(level=9, wbits=-15, memLevel=mem_level)
    chunks = []
    start = 0
    for end in boundaries:
        chunks.append(compressor.compress(data[start:end]))
        chunks.append(compressor.flush(zlib.Z_BLOCK))
        start = end
    chunks.append(compressor.compress(data[start:]))
    chunks.append(compressor.flush())
    return b"".join(chunks)


def _compressed_renderer(data, capacity):
    options = [_deflate(data, 8)]
    assets = re.finditer(rb"(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{4096,}={0,2}", data)
    boundaries = [pos for match in assets for pos in match.span() if 0 < pos < len(data)]
    if boundaries:
        options.append(_deflate(data, 7, boundaries))
    options.append(_deflate(data, 7))
    for candidate in options:
        if len(candidate) <= capacity:
            return candidate
    raise ValueError("patched Gemini renderer does not fit the language-server ZIP slot")


def _patch_renderer(binary, apply):
    entry, archive_start, archive_end = _renderer_archive(binary)
    local, central, data_start, capacity = entry
    source = _renderer_source(binary)
    if "agyLabGeminiStatus" in source:
        raise ValueError("language-server renderer already contains the AGY Lab Gemini patch")
    patched = patch_gemini_models(patch_orchestrator(source))
    updated = patched.encode("utf-8")
    compressed = _compressed_renderer(updated, capacity)
    if not apply:
        return len(updated)
    metadata = struct.pack("<III", zlib.crc32(updated), len(compressed), len(updated))
    binary[local + 14:local + 26] = metadata
    binary[central + 16:central + 28] = metadata
    binary[data_start:data_start + capacity] = compressed + bytes(capacity - len(compressed))
    if "agyLabGeminiStatus" not in _renderer_source(binary):
        raise ValueError("patched renderer verification failed")
    return len(updated)


def _jump(source, target):
    displacement = target - source - 5
    if not -(1 << 31) <= displacement < (1 << 31):
        raise ValueError("Gemini executor branch is outside x64 rel32 range")
    return b"\xE9" + struct.pack("<i", displacement)


def _patch_executor(image, apply):
    pad, lookup, execution = LAYOUTS[TARGET]
    for rva, size, digest in (lookup, execution):
        if hashlib.sha256(image.read(rva, size, executable=True)).hexdigest() != digest:
            raise ValueError(f"unexpected 2.39.0 Gemini executor function at {rva:#x}")
    if image.read(pad, len(X64), executable=True) != b"\xCC" * len(X64):
        raise ValueError("2.39.0 Gemini executor adapter padding is occupied")

    wrapper = image.read(execution[0], execution[1], executable=True)
    barrier = struct.unpack_from("<i", wrapper, 0x33)[0]
    code = bytearray(X64)
    lookup_load = lookup[0] + 0x36
    code[0x12:0x17] = _jump(pad + 0x12, lookup_load + 7)
    code[0x114:] = _jump(pad + 0x114, execution[0] + 0x44)
    edits = [
        (pad, bytes(code)),
        (lookup_load, _jump(lookup_load, pad) + b"\x90\x90"),
        (execution[0] + 0x2D, b"\x0E"),
        (execution[0] + 0x33, struct.pack("<i", barrier + 0x40)),
        (execution[0] + 0x37, _jump(execution[0] + 0x37, pad + 0x17)),
        (execution[0] + 0x3C, _jump(execution[0] + 0x3C, pad + 0x36) + b"\x90" * 3),
    ]
    if apply:
        for rva, data in edits:
            image.write(rva, data, executable=True)
        for rva, data in edits:
            if image.read(rva, len(data), executable=True) != data:
                raise ValueError(f"Gemini executor patch verification failed at {rva:#x}")


def _patch_environment(image, apply):
    """Redirect the native Gemini SDK to the host-provided local transport."""

    if len(ENV_BLOCK) > image.size_of_headers - ENV_BLOCK_RVA:
        raise ValueError("Gemini environment literal block does not fit in PE headers")

    current_block = image.read(ENV_BLOCK_RVA, len(ENV_BLOCK))
    if current_block not in (bytes(len(ENV_BLOCK)), ENV_BLOCK):
        raise ValueError("Gemini environment literal padding is occupied")

    edits = []
    for instruction, expected, old_name, new_name in ENV_LOADS:
        actual = image.read(instruction, len(expected), executable=True)
        if actual == expected:
            old_target = instruction + 7 + struct.unpack_from("<i", expected, 3)[0]
            if image.read(old_target, len(old_name)) != old_name:
                raise ValueError(f"unexpected native Gemini environment name at {old_target:#x}")
            target = ENV_BLOCK_RVA + ENV_BLOCK.index(new_name)
            replacement = expected[:3] + struct.pack("<i", target - (instruction + 7)) + expected[7:]
            edits.append((instruction, replacement))
            continue

        # Allow a second verification pass over an already environment-patched
        # binary. Deployment normally starts from the pristine backup, but this
        # makes the patcher safe to use for an in-place repair as well.
        if actual[:3] == b"\x48\x8d\x05":
            target = instruction + 7 + struct.unpack_from("<i", actual, 3)[0]
            expected_target = ENV_BLOCK_RVA + ENV_BLOCK.index(new_name)
            if target == expected_target and actual[7:] == expected[7:]:
                continue
        raise ValueError(f"unexpected Gemini environment lookup at {instruction:#x}")

    if apply:
        image.write(ENV_BLOCK_RVA, ENV_BLOCK)
        for rva, data in edits:
            image.write(rva, data, executable=True)
        if image.read(ENV_BLOCK_RVA, len(ENV_BLOCK)) != ENV_BLOCK:
            raise ValueError("Gemini environment literal verification failed")
        for rva, data in edits:
            if image.read(rva, len(data), executable=True) != data:
                raise ValueError(f"Gemini environment lookup verification failed at {rva:#x}")


def patch_language_server(filename, version, apply):
    if version != TARGET[2]:
        raise ValueError(f"AGY Lab Gemini BYOM patch supports Antigravity {TARGET[2]} on Windows x64; found {version}")
    mode = mmap.ACCESS_WRITE if apply else mmap.ACCESS_READ
    with Path(filename).open("r+b" if apply else "rb") as stream:
        with mmap.mmap(stream.fileno(), 0, access=mode) as binary:
            image = PEImage(binary)
            renderer_size = _patch_renderer(binary, apply)
            _patch_executor(image, apply)
            _patch_environment(image, apply)
            if apply:
                stream.flush()
    return renderer_size


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    size = patch_language_server(args.binary, args.version, args.apply)
    operation = "Applied" if args.apply else "Compatible"
    print(
        f"{operation}: AGY Lab Gemini Renderer, x64 executor and local environment transport, "
        f"Antigravity {args.version}, renderer={size} bytes"
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"AGY Lab Gemini patch failed: {error}", file=sys.stderr)
        sys.exit(1)
