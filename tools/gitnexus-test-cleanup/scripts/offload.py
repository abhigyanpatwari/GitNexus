#!/usr/bin/env python3
"""Mac entry point. Stream from one identified GitNexus dev container, never stage in it."""
import argparse
import gzip
import io
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tarfile

import probe as p
from receiver import Reader, archive, restore, verify


def send(path, entries, fingerprint, output=None):
    """Only approved regular files and directories. Hash what was actually sent."""
    names = {}
    with gzip.GzipFile(fileobj=output or sys.stdout.buffer, mode="wb", compresslevel=1) as gz, \
            tarfile.open(mode="w|", fileobj=gz) as tar:
        for rel, expected in sorted(entries.items()):
            item = Path(path) / rel
            info = tarfile.TarInfo(str(Path("data") / rel))
            info.mtime, info.mode = expected[7] // 10**9, expected[4] & 0o777
            with p.directory(item.parent) as fd:
                s = os.stat(item.name, dir_fd=fd, follow_symlinks=False)
                if p.stamp(s) != expected:
                    raise ValueError("Change during streaming")
                if stat.S_ISDIR(s.st_mode):
                    info.type = tarfile.DIRTYPE
                    tar.addfile(info)
                    names[info.name] = None
                elif stat.S_ISREG(s.st_mode):
                    with os.fdopen(os.open(item.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                           dir_fd=fd), "rb") as f:
                        if p.stamp(os.fstat(f.fileno())) != expected:
                            raise ValueError("File replaced")
                        reader = Reader(f)
                        info.size = s.st_size
                        tar.addfile(info, reader)
                        if p.stamp(os.fstat(f.fileno())) != expected:
                            raise ValueError("File changed during transfer")
                        names[info.name] = reader.hash.hexdigest()
                else:
                    raise ValueError("Links and special files cannot be archived")
        manifest = json.dumps(dict(original=path, fingerprint=fingerprint, members=names)).encode()
        info = tarfile.TarInfo("manifest.json")
        info.size = len(manifest)
        tar.addfile(info, io.BytesIO(manifest))


# Only selected fields, including mount destinations. Never dump docker inspect or env.
FIELDS = "{{json .Id}}\t{{json .Name}}\t{{json .State.StartedAt}}\t{{json .Config.WorkingDir}}\t{{json .Mounts}}"
CHECK = """import json,os,pwd,sys
from pathlib import Path
r=Path(sys.argv[1])
try:
 a,b=r/'package.json',r/'gitnexus/package.json'
 if r.resolve()==r and (r/'.git').exists() and all(f.is_file() and not f.is_symlink() and f.stat().st_size<=65536 for f in (a,b)) and json.loads(a.read_bytes())['name']=='gitnexus-monorepo' and json.loads(b.read_bytes())['name']=='gitnexus':
  uid=b.stat().st_uid
  if a.stat().st_uid==uid and os.getuid() in (0,uid):
   print(json.dumps([str(r.resolve()),uid,pwd.getpwuid(uid).pw_name]))
except (OSError,KeyError,ValueError): pass
"""


def output(*argv):
    return subprocess.check_output(argv, stderr=subprocess.DEVNULL, timeout=15).decode().strip()


def discover(container=None, repo=None):
    context = output("docker", "context", "show")
    docker = ["docker", "--context", context]
    found = []
    for cid in output(*docker, "ps", "--no-trunc", "--quiet", "--filter", "status=running").splitlines():
        ident, name, started, cwd, mounts = map(json.loads, output(
            *docker, "inspect", "--format", FIELDS, cid).split("\t"))
        if cid != ident or (container and container not in {cid, name.lstrip("/")}):
            continue
        candidates = {repo} if repo else {cwd, *(m["Destination"] for m in mounts)}
        if not repo and Path(cwd).name in {"gitnexus", "gitnexus-web"}:
            candidates.add(str(Path(cwd).parent))
        for path in sorted(candidates - {"", "/"}):
            try:
                result = output(*docker, "exec", cid, "python3", "-I", "-B", "-c", CHECK, path)
            except subprocess.CalledProcessError:
                continue
            if result:
                root, uid, user = json.loads(result)
                found.append((dict(context=context, id=cid, name=name.lstrip("/"), started=started,
                                   repo=root, uid=uid, user=user,
                                   volumes=[m["Destination"] for m in mounts if m["Type"] == "volume"]),
                              [m["Source"] for m in mounts if m["Type"] == "bind"]))
    if len(found) != 1:
        raise ValueError("Ambiguous target")
    return found[0]


# Load only this skill's local source into a fresh interpreter. Send JSON over stdin.
BOOT = """import json,sys,types
req=json.load(sys.stdin)
for key,source in req.pop('sources').items():
 mod=sys.modules[key]=types.ModuleType(key)
 exec(compile(source,key+'.py','exec'),mod.__dict__)
sys.exit(sys.modules['cleanup'].main(**req))
"""


def remote(target, argv, review, receipts=None, stream=None, dest=None):
    sources = {k: Path(__file__).with_name(k + ".py").read_text()
               for k in ("probe", "receiver", "offload", "cleanup")}
    req = dict(sources=sources, docker=target, argv=argv, reviewed=review, receipts=receipts, stream=stream)
    return subprocess.run(["docker", "--context", target["context"], "exec", "-i",
                           "--user", str(target["uid"]), "--workdir", target["repo"],
                           target["id"], "python3", "-I", "-B", "-c", BOOT],
                          input=json.dumps(req).encode(), stdout=dest, stderr=subprocess.DEVNULL).returncode


def mac_command(host, *args):
    """Use only a supplied, already trusted host. Never discover or configure SSH."""
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]*", host):
        raise ValueError("Use an existing SSH alias")
    receiver = Path(__file__).with_name("receiver.py").read_text()
    return ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
            "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oConnectTimeout=10",
            "-oServerAliveInterval=20", "-oServerAliveCountMax=3", host,
            shlex.join(["python3", "-I", "-B", "-c", receiver, *args])]


def push(host, base, item, entries):
    proof = {key: item[key] for key in ("path", "entries", "fingerprint")}
    cmd = mac_command(host, "receive", str(p.absolute(base)), json.dumps(proof))
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as peer:
        if peer.stdout.readline(16) != b"ready\n":
            raise ValueError("Mac receiver unavailable")
        send(item["path"], entries, item["fingerprint"], peer.stdin)
        peer.stdin.close()
        response = peer.stdout.readline(65536)
        if peer.wait(timeout=300):
            raise ValueError("Unverified transfer")
    folder, stamp = json.loads(response)
    if stamp != item["fingerprint"]:
        raise ValueError("Wrong archive receipt")
    return str(p.absolute(folder))


def main():
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--container")
    cli.add_argument("--repo")
    cli.add_argument("--archive-to", type=Path)
    cli.add_argument("--mac-host")
    cli.add_argument("args", nargs=argparse.REMAINDER)
    opts = cli.parse_args()
    args = opts.args or ["plan"]
    if args[0] == "restore":
        if opts.mac_host:
            subprocess.run(mac_command(opts.mac_host, *args), check=True, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return 0
        restore(Path(args[1]), Path(args[2]))
        return 0
    if opts.mac_host:
        raise ValueError("Use cleanup.py inside the container")
    target, binds = discover(opts.container, opts.repo)
    review, receipts = None, {}
    if args[0] == "apply":
        review = json.loads(Path(args[1]).read_bytes())
        if (len(args) != 4 or args[2] != "--approve" or review["target"].get("docker") != target
                or review["id"] != args[3] or args[3] != p.digest({k:v for k,v in review.items() if k != "id"})):
            raise ValueError("Container, user, plan or project changed")
        copies = {}
        for row in review["items"]:
            if row["action"] == "archive" and opts.archive_to:
                base = opts.archive_to.resolve(strict=True)
                if any(base.is_relative_to(Path(b)) for b in binds):
                    raise ValueError("Cannot archive onto a container bind mount")
                def stream(f):
                    if remote(target, args, review, stream=row["path"], dest=f):
                        raise ValueError("Incomplete stream")
                folder = archive(base, row, stream)
                print(json.dumps({"verified_archive": str(folder), "original": row["path"]}), file=sys.stderr)
                copies[folder] = row
        if discover(opts.container, opts.repo)[0] != target:
            raise ValueError("Docker target changed")
        for folder, row in copies.items():
            manifest = json.loads((folder / "manifest.json").read_bytes())
            if (manifest["fingerprint"] != row["fingerprint"] or manifest["original"] != row["path"]
                    or verify(folder / "copy.tar.gz") != manifest):
                raise ValueError("Archive changed before removal")
            receipts[row["path"]] = row["fingerprint"]
    return remote(target, args, review, receipts)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, IndexError, EOFError, tarfile.TarError, subprocess.SubprocessError):
        sys.exit("Check container selection, plan or archive. Verify retained paths before retrying.")
