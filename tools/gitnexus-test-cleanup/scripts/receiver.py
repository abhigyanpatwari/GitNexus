"""Private Mac archive receipt and recovery. Also runs over an existing trusted SSH connection."""
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile
import tempfile


class Reader:
    def __init__(self, src):
        self.src, self.hash = src, hashlib.sha256()

    def read(self, n):
        block = self.src.read(n)
        self.hash.update(block)
        return block


def verify(blob, destination=None):
    """Read the entire gzip including its CRC. Never follow archive-controlled links."""
    names, manifest = {}, None
    with gzip.open(blob, "rb") as src:
        with tarfile.open(mode="r|", fileobj=src) as tar:
            for item in tar:
                name = item.name
                rel = PurePosixPath(name)
                if manifest is not None:
                    raise ValueError("Unexpected member")
                if name == "manifest.json" and item.isfile() and item.size < 64 * 1024 * 1024:
                    manifest = json.load(tar.extractfile(item))
                    continue
                if (not rel.parts or rel.parts[0] != "data" or ".." in rel.parts
                        or str(rel) != name or name in names or len(names) >= 120_000):
                    raise ValueError("Invalid archive path")
                dest = destination.joinpath(*rel.parts[1:]) if destination else None
                if item.isdir():
                    if dest and name != "data":
                        dest.mkdir(mode=0o700)
                    names[name] = None
                elif item.isfile():
                    reader = Reader(tar.extractfile(item))
                    f = dest.open("xb") if dest else None
                    try:
                        while block := reader.read(1024 * 1024):
                            if f:
                                f.write(block)
                    finally:
                        if f:
                            f.close()
                    if dest:
                        dest.chmod(0o600 | (item.mode & 0o100))
                    names[name] = reader.hash.hexdigest()
                else:
                    raise ValueError("Unsafe archive member")
        while src.read(1024 * 1024):
            pass
    if not manifest or names.get("data", False) is not None or manifest["members"] != names:
        raise ValueError("Manifest verification failed")
    return manifest


def archive(base, item, stream):
    if sys.platform != "darwin":
        raise ValueError("Choose a private local destination on the Mac")
    folder = Path(tempfile.mkdtemp(dir=base, prefix="gitnexus-offload-"))
    blob = folder / "copy.tar.gz"
    index = folder / "manifest.json"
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
        with index.open("x") as f:
            os.fchmod(f.fileno(), 0o600)
            json.dump(manifest, f)
            f.flush()
            os.fsync(f.fileno())
        return folder
    except BaseException:
        # Only our private partial transfer. Never remove the source on this path.
        for file in (index, blob):
            file.unlink(missing_ok=True)
        folder.rmdir()
        raise


def restore(folder, dest):
    blob = folder / "copy.tar.gz"
    expected = json.loads((folder / "manifest.json").read_bytes())
    if verify(blob) != expected:
        raise ValueError("Wrong manifest")
    dest.mkdir(mode=0o700, exist_ok=False)
    if verify(blob, dest) != expected:
        raise ValueError("Archive changed during recovery")


if __name__ == "__main__":
    if sys.platform != "darwin":
        sys.exit(1)
    if sys.argv[1] == "restore":
        restore(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == "receive":
        def copy(f):
            print("ready", flush=True)
            shutil.copyfileobj(sys.stdin.buffer, f, 1024 * 1024)

        item = json.loads(sys.argv[3])
        folder = archive(Path(sys.argv[2]).resolve(strict=True), item, copy)
        print(json.dumps([str(folder), item["fingerprint"]]))
    else:
        sys.exit(1)
