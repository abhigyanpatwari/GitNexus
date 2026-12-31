"""Private Mac archive receipt and recovery. Also runs over an existing trusted SSH connection."""
from contextlib import contextmanager
from decimal import Decimal
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import sys
import tarfile
import tempfile
import unicodedata

MANIFEST = "manifest.json"
BLOB = "copy.tar.gz"
BUFFER = 1024 * 1024
MAX_MANIFEST = 64 * BUFFER


class Reader:
    def __init__(self, src):
        self.src, self.hash = src, hashlib.sha256()

    def read(self, n):
        block = self.src.read(n)
        self.hash.update(block)
        return block


def checked_name(name, names, aliases):
    rel = PurePosixPath(name)
    if (not rel.parts or rel.parts[0] != "data" or ".." in rel.parts
            or str(rel) != name or len(names) >= 120_000):
        raise ValueError("Invalid archive path")
    key = unicodedata.normalize("NFD", name).casefold()
    if key in aliases:
        raise ValueError("Conflicting Mac filenames")
    aliases.add(key)
    if name != "data" and names.get(str(rel.parent), False) is not None:
        raise ValueError("Missing parent directory")
    return rel


def read_member(tar, item, dest):
    if item.isdir():
        if dest:
            dest.mkdir(mode=0o700)
        return None
    if not item.isfile():
        raise ValueError("Unsafe archive member")
    reader = Reader(tar.extractfile(item))
    f = dest.open("xb") if dest else None
    try:
        while block := reader.read(BUFFER):
            if f:
                f.write(block)
    finally:
        if f:
            f.close()
    return reader.hash.hexdigest()


def read_archive(tar, destination):
    names, aliases, manifest = {}, set(), None
    metadata = {}
    for item in tar:
        if manifest is not None:
            raise ValueError("Unexpected member")
        if item.name == MANIFEST and item.isfile() and item.size < MAX_MANIFEST:
            manifest = json.load(tar.extractfile(item))
            continue
        rel = checked_name(item.name, names, aliases)
        dest = None
        if destination:
            path = destination.joinpath(*rel.parts[1:])
            modified = int(Decimal(item.pax_headers.get("mtime", str(item.mtime))).scaleb(9))
            metadata[path] = modified, item.mode & 0o700
            if len(rel.parts) > 1:
                dest = path
        names[item.name] = read_member(tar, item, dest)
    if not manifest or names.get("data", False) is not None or manifest["members"] != names:
        raise ValueError("Manifest verification failed")
    # Keep only original owner permissions. Finalize children before their parent.
    for path, (timestamp, mode) in reversed(metadata.items()):
        os.utime(path, ns=(timestamp, timestamp), follow_symlinks=False)
        path.chmod(mode)
    return manifest


def verify(blob, destination=None):
    """Hash every regular file, require exact member names and read through the gzip CRC."""
    with gzip.open(blob, "rb") as src:
        with tarfile.open(mode="r|", fileobj=src) as tar:
            manifest = read_archive(tar, destination)
        while block := src.read(BUFFER):
            if block.strip(b"\0"):
                raise ValueError("Unexpected bytes after archive")
    return manifest


def check_volume(folder, members):
    """Try every actual name on the target filesystem, with empty file placeholders."""
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        for name, digest in members.items():
            if name == "data":
                continue
            dest = Path(tmp).joinpath(*PurePosixPath(name).parts[1:])
            if digest is None:
                dest.mkdir(mode=0o700)
            else:
                dest.touch(mode=0o600, exist_ok=False)


def owned_directory(path):
    if not path.is_absolute() or ".." in path.parts or path.is_symlink():
        raise ValueError("Choose an absolute, owned directory")
    folder = Path(os.path.realpath(path, strict=True))
    st = folder.stat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
        raise ValueError("Directory must be owned by the current user and protected from other writers")
    return folder


def archive(base, item, stream):
    if sys.platform != "darwin":
        raise ValueError("Choose a private local destination on the Mac")
    folder = Path(tempfile.mkdtemp(dir=owned_directory(base), prefix="gitnexus-offload-"))
    blob = folder / BLOB
    index = folder / MANIFEST
    try:
        with blob.open("xb") as f:
            os.fchmod(f.fileno(), 0o600)
            stream(f)
            f.flush()
            os.fsync(f.fileno())
        manifest = verify(blob)
        if (manifest["original"] != item["path"] or manifest["fingerprint"] != item["fingerprint"]
                or len(manifest["members"]) != item["entries"]):
            raise ValueError("Archive does not match reviewed directory")
        check_volume(folder, manifest["members"])
        with index.open("x") as f:
            os.fchmod(f.fileno(), 0o600)
            json.dump(manifest, f)
            f.flush()
            os.fsync(f.fileno())
        # Persist the names of both files and the new folder before issuing a receipt.
        with archive_root(folder) as directory:
            os.fsync(directory)
            parent = os.open("..", os.O_RDONLY | os.O_DIRECTORY, dir_fd=directory)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
        return folder
    except BaseException:
        # Only our private partial transfer. Never remove the source on this path.
        for file in (index, blob):
            file.unlink(missing_ok=True)
        folder.rmdir()
        raise


@contextmanager
def private_member(parent, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except OSError as exc:
        raise ValueError("Expected a private archive file") from exc
    with os.fdopen(fd, "rb") as file:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid()
                or st.st_nlink != 1 or st.st_mode & 0o077):
            raise ValueError("Expected a private archive file")
        yield file


@contextmanager
def archive_root(folder):
    base = owned_directory(folder.parent)
    canonical = os.path.realpath(folder, strict=True)
    if not canonical.startswith(str(base) + os.sep) or canonical != str(base / folder.name):
        raise ValueError("Choose the original archive directory")
    expected = folder.lstat()
    if (not stat.S_ISDIR(expected.st_mode) or expected.st_uid != os.getuid()
            or expected.st_mode & 0o077):
        raise ValueError("Expected a private archive directory")
    root = os.open(canonical, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        if not os.path.samestat(expected, os.fstat(root)):
            raise ValueError("Archive directory changed")
        yield root
    finally:
        os.close(root)


def verified_copy(folder, destination=None):
    with archive_root(folder) as root:
        with private_member(root, MANIFEST) as index:
            data = index.read(MAX_MANIFEST)
            if len(data) >= MAX_MANIFEST:
                raise ValueError("Oversized archive manifest")
            expected = json.loads(data)
        with private_member(root, BLOB) as blob:
            if verify(blob, destination) != expected:
                raise ValueError("Wrong manifest")
        return expected


def restore(folder, dest):
    if not dest.name or ".." in dest.parts:
        raise ValueError("Choose a fresh recovery directory")
    parent = owned_directory(dest.parent)
    canonical = os.path.realpath(parent / dest.name)
    if not canonical.startswith(str(parent) + os.sep) or canonical != str(parent / dest.name):
        raise ValueError("Recovery must stay directly under the approved parent")
    fresh = Path(canonical)
    if os.path.lexists(fresh):
        raise FileExistsError("Choose a new recovery directory")
    expected = verified_copy(folder)
    # Publish only a fully verified tree. A failure cleans the private staging
    # directory, leaving the requested recovery path available for a retry.
    with tempfile.TemporaryDirectory(dir=parent) as staging:
        recovered = Path(staging) / "data"
        recovered.mkdir(mode=0o700)
        if verified_copy(folder, recovered) != expected:
            raise ValueError("Archive changed during recovery")
        fresh.mkdir(mode=0o700, exist_ok=False)
        reserved = fresh.lstat()
        try:
            recovered.rename(fresh)
        finally:
            if os.path.lexists(fresh) and os.path.samestat(reserved, fresh.lstat()):
                fresh.rmdir()


if __name__ == "__main__":
    if sys.platform != "darwin":
        sys.exit(1)
    if sys.argv[1] == "restore":
        restore(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == "receive":
        def copy(f):
            print(json.dumps({"ready": str(Path(f.name).parent)}), flush=True)
            shutil.copyfileobj(sys.stdin.buffer, f, 1024 * 1024)

        item = json.loads(sys.argv[3])
        folder = archive(Path(sys.argv[2]), item, copy)
        print(json.dumps([str(folder), item["fingerprint"]]))
    else:
        sys.exit(1)
