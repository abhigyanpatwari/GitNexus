#!/usr/bin/env python3
"""Mac entry point. Stream from one identified GitNexus dev container, never stage in it."""
import argparse
from contextlib import redirect_stderr
from decimal import Decimal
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
from receiver import Reader, archive, restore, verified_copy


def send(path, entries, fingerprint, output=None):
    """Only approved regular files and directories. Hash what was actually sent."""
    names = {}
    with gzip.GzipFile(fileobj=output or sys.stdout.buffer, mode="wb", compresslevel=1) as gz, \
            tarfile.open(mode="w|", fileobj=gz) as tar:
        # A leading space or dash sorts before ".". Always send the root first.
        for rel, expected in sorted(entries.items(), key=lambda pair: (pair[0] != ".", pair[0])):
            item = Path(path) / rel
            info = tarfile.TarInfo(str(Path("data") / rel))
            info.mtime, info.mode = expected[7] // 10**9, expected[4] & 0o777
            info.pax_headers = {"mtime": format(Decimal(expected[7]).scaleb(-9), "f")}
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
        manifest = json.dumps({"original": path, "fingerprint": fingerprint, "members": names}).encode()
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
   account=pwd.getpwuid(uid)
   print(json.dumps(dict(repo=str(r),uid=uid,user=account.pw_name,npm=str(Path(account.pw_dir)/'.npm'),
    checkout=[r.stat().st_dev,r.stat().st_ino],namespace=os.readlink('/proc/self/ns/mnt'),host=os.uname().nodename)))
except (OSError,KeyError,ValueError): sys.exit(0)
"""


def output(*argv):
    return subprocess.check_output(argv, stderr=subprocess.DEVNULL, timeout=15).decode().strip()


def project_roots(cwd, mounts, repo):
    candidates = {repo} if repo else {cwd, *(m["Destination"] for m in mounts)}
    if not repo and Path(cwd).name in {"gitnexus", "gitnexus-web"}:
        candidates.add(str(Path(cwd).parent))
    return sorted(candidates - {"", "/"})


def containers(docker):
    # Paused workers can still hold files. Inspect mounts even when an explicit
    # selection limits which container may execute the project probe.
    ids = output(*docker, "ps", "--no-trunc", "--quiet", "--filter", "status=running",
                 "--filter", "status=paused", "--filter", "status=restarting")
    for cid in ids.splitlines():
        ident, name, started, cwd, mounts = map(json.loads, output(
            *docker, "inspect", "--format", FIELDS, cid).split("\t"))
        if cid != ident:
            raise ValueError("Container changed during inspection")
        yield cid, name.lstrip("/"), started, cwd, mounts


def exclusive_volume(docker, mount, all_mounts):
    name = mount.get("Name", "")
    if (mount["Type"] != "volume" or not re.fullmatch(r"[\w][\w.-]*", name, re.ASCII)
            or not mount.get("Source")):
        return False
    source = p.absolute(mount["Source"])
    for other in all_mounts:
        if other is mount or not other.get("Source"):
            continue
        path = p.absolute(other["Source"])
        if path.is_relative_to(source) or source.is_relative_to(path):
            return False
    # Reject remote drivers and local bind/NFS options. Never print driver options.
    fmt = '{{if and (eq .Driver "local") (not .Options)}}local{{end}}'
    return output(*docker, "volume", "inspect", "--format", fmt, name) == "local"


def discover(container=None, repo=None):
    context = output("docker", "context", "show")
    docker = ["docker", "--context", context]
    fleet = list(containers(docker))
    found = []
    for cid, name, started, cwd, mounts in fleet:
        if container and container not in {cid, name}:
            continue
        for path in project_roots(cwd, mounts, repo):
            try:
                result = output(*docker, "exec", cid, "python3", "-I", "-B", "-c", CHECK, path)
            except subprocess.CalledProcessError:
                continue
            if result:
                target = json.loads(result)
                target.update(context=context, id=cid, name=name, started=started)
                found.append((target, mounts))
    if len(found) != 1:
        raise ValueError("Ambiguous target")
    target, mounts = found[0]
    selected = {target["repo"], target.pop("npm")}
    attached = [m for entry in fleet for m in entry[-1]]
    target["volumes"] = sorted(m["Destination"] for m in mounts if m["Type"] == "volume")
    target["exclusive"] = sorted(m["Destination"] for m in mounts
                                 if m["Destination"] in selected and exclusive_volume(docker, m, attached))
    return target, [m["Source"] for m in mounts if m["Type"] == "bind"]


# Load only this skill's local source into a fresh interpreter. Send JSON over stdin.
BOOT = """import json,sys,types
req=json.load(sys.stdin)
for key,source in req.pop('sources').items():
 mod=sys.modules[key]=types.ModuleType(key)
 exec(compile(source,key+'.py','exec'),mod.__dict__)
if 'inspect_repo' in req:
 if sys.platform!='darwin': sys.exit(1)
 print(json.dumps(sys.modules['offload'].discover(repo=req['inspect_repo'])[0]))
 sys.exit(0)
sys.exit(sys.modules['offload'].container_main(req))
"""


def container_main(req):
    """Keep arbitrary argparse text and exception details off the bridge."""
    import cleanup
    try:
        with redirect_stderr(io.StringIO()):
            code = cleanup.main(**req)
    except SystemExit as exc:
        if exc.code:
            print("cleanup:usage", file=sys.stderr)
        return exc.code
    except cleanup.ERRORS + (EOFError, tarfile.TarError, StopIteration):
        print("cleanup:check", file=sys.stderr)
        return 1
    if code:
        print("cleanup:result", file=sys.stderr)
    return code


def sources():
    return {k: Path(__file__).with_name(k + ".py").read_text()
            for k in ("probe", "receiver", "offload", "cleanup")}


def remote(target, argv, review, receipts=None, stream=None, dest=None):
    req = {"sources": sources(), "docker": target, "argv": argv, "reviewed": review,
           "receipts": receipts, "stream": stream}
    command = ["docker", "--context", target["context"], "exec", "-i",
               "--user", str(target["uid"]), "--workdir", target["repo"],
               target["id"], "python3", "-I", "-B", "-c", BOOT]
    result = subprocess.run(command, input=json.dumps(req).encode(), stdout=dest, stderr=subprocess.PIPE)
    if result.returncode:
        # Only relay known diagnostics. Docker and Python stderr can contain secrets.
        tag = result.stderr.strip()
        messages = {
            b"cleanup:usage": "Check the container command arguments with --help.",
            b"cleanup:check": "Check GitNexus identity, inspection access, plan and archive transfer.",
        }
        if tag != b"cleanup:result":
            print(messages.get(tag, "Docker exec failed. Check the context, container, user and worktree."),
                  file=sys.stderr)
    return result.returncode


# Only this checkout's receiver is sent. The remote command is constant, even
# when an approved path contains quotes. Metadata stays off the command line.
MAC_BOOT = """import json,sys
req=json.loads(sys.stdin.buffer.readline(131072))
sys.argv=['receiver.py',*req['args']]
exec(compile(req['receiver'],'receiver.py','exec'))
"""


def receiver_request(*args):
    receiver = p.small(Path(__file__).resolve().with_name("receiver.py")).decode()
    return json.dumps({"receiver": receiver, "args": args}).encode() + b"\n"


def mac_command(host, boot=MAC_BOOT):
    """Use only a supplied, already trusted host. Never discover or configure SSH."""
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]*", host):
        raise ValueError("Use an existing SSH alias")
    return ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
            "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oConnectTimeout=10",
            "-oServerAliveInterval=20", "-oServerAliveCountMax=3", host,
            shlex.join(["python3", "-I", "-B", "-c", boot])]


def host_identity(host, repo):
    request = {"sources": sources(), "inspect_repo": repo}
    result = subprocess.check_output(mac_command(host, BOOT), input=json.dumps(request).encode(),
                                     stderr=subprocess.DEVNULL, timeout=90)
    return json.loads(result)


def push(host, base, item, entries):
    proof = {key: item[key] for key in ("path", "entries", "fingerprint")}
    request = receiver_request("receive", str(p.absolute(base)), json.dumps(proof))
    with subprocess.Popen(mac_command(host), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as peer:
        peer.stdin.write(request)
        peer.stdin.flush()
        pending = str(p.absolute(json.loads(peer.stdout.readline(65536))["ready"]))
        try:
            send(item["path"], entries, item["fingerprint"], peer.stdin)
            peer.stdin.close()
            response = peer.stdout.readline(65536)
            if peer.wait(timeout=300):
                raise ValueError("Unverified transfer")
            folder, stamp = json.loads(response)
            if folder != pending or stamp != item["fingerprint"]:
                raise ValueError("Wrong archive receipt")
        except BaseException:
            print(json.dumps({"unconfirmed_archive": pending, "original": item["path"]}), file=sys.stderr)
            raise
    return pending


def restore_command(opts, args):
    if len(args) != 3:
        raise ValueError("Supply the archive and a fresh recovery directory")
    folder, dest = map(p.absolute, args[1:])
    if opts.mac_host:
        subprocess.run(mac_command(opts.mac_host), check=True,
                       input=receiver_request("restore", str(folder), str(dest)),
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        restore(folder, dest)
    return 0


def receive_copy(target, args, review, base, row):
    def stream(f):
        if remote(target, args, review, stream=row["path"], dest=f):
            raise ValueError("Incomplete stream")
    folder = archive(base, row, stream)
    print(json.dumps({"verified_archive": str(folder), "original": row["path"]}), file=sys.stderr)
    return folder


def receive_approved(target, args, review, destination, binds):
    if not destination:
        return {}
    base = destination.resolve(strict=True)
    if any(base.is_relative_to(Path(b)) for b in binds):
        raise ValueError("Cannot archive onto a container bind mount")
    return {receive_copy(target, args, review, base, row): row
            for row in review["items"] if row["action"] == "archive"}


def mac_apply(opts, args, target, binds):
    if len(args) != 4 or args[2] != "--approve":
        raise ValueError("Supply the reviewed plan and approval ID")
    review = p.read_plan(args[1])
    if (review["target"].get("docker") != target or review["id"] != args[3]
            or args[3] != p.digest({k: v for k, v in review.items() if k != "id"})):
        raise ValueError("Container, user, plan or project changed")
    copies = receive_approved(target, args, review, opts.archive_to, binds)
    receipts = {}
    for folder, row in copies.items():
        manifest = verified_copy(folder)
        if manifest["fingerprint"] != row["fingerprint"] or manifest["original"] != row["path"]:
            raise ValueError("Archive changed before removal")
        receipts[row["path"]] = row["fingerprint"]
    if discover(opts.container, opts.repo)[0] != target:
        raise ValueError("Docker target changed")
    return remote(target, args, review, receipts)


def main():
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--container")
    cli.add_argument("--repo")
    cli.add_argument("--archive-to", type=p.absolute)
    cli.add_argument("--mac-host")
    cli.add_argument("args", nargs=argparse.REMAINDER)
    opts = cli.parse_args()
    args = opts.args or ["plan"]
    if args[0] == "restore":
        return restore_command(opts, args)
    if opts.mac_host:
        raise ValueError("Use cleanup.py inside the container")
    target, binds = discover(opts.container, opts.repo)
    if args[0] == "apply":
        return mac_apply(opts, args, target, binds)
    return remote(target, args, None)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, IndexError, EOFError, tarfile.TarError, subprocess.SubprocessError):
        sys.exit("Check container selection, plan or archive. Verify retained paths before retrying.")
