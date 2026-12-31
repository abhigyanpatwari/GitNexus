"""Read-only Linux probes. Never return command lines, file contents or environment."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
from contextlib import contextmanager

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
PROC = Path("/proc")
LIMIT = 120_000


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def absolute(path):
    p = Path(path)
    if not p.is_absolute() or ".." in p.parts or str(p).startswith("//"):
        raise ValueError("Use an absolute path with no parent traversal")
    return p


@contextmanager
def directory(path):
    """Open every component without following a symlink."""
    fd = os.open("/", DIR)
    try:
        for name in absolute(path).parts[1:]:
            child = os.open(name, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def small(path, limit=65536):
    with directory(path.parent) as parent:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as f:
            s = os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_size > limit:
                raise ValueError("Expected a small regular file")
            return f.read(limit + 1)


def metadata(path):
    # Worker histories for a full suite can exceed the package metadata budget.
    obj = json.loads(small(path, 1024 * 1024) if path.name == "run.json" else small(path))
    if not isinstance(obj, dict):
        raise ValueError("Invalid metadata")
    return obj


def git(repo, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.check_output(["git", "--no-optional-locks", "-C", repo, *args],
                                   env=env, stderr=subprocess.DEVNULL, timeout=25)


def identity(repo):
    root = absolute(os.fsdecode(git(repo, "rev-parse", "--show-toplevel").removesuffix(b"\n")))
    if (metadata(root / "package.json").get("name") != "gitnexus-monorepo"
            or metadata(root / "gitnexus/package.json").get("name") != "gitnexus"
            or any((root / part / "package.json").lstat().st_uid != os.getuid()
                   for part in ("", "gitnexus"))):
        raise ValueError("Not a confirmed GitNexus checkout")
    common = absolute(os.fsdecode(git(root, "rev-parse", "--path-format=absolute",
                                      "--git-common-dir").removesuffix(b"\n")))
    data = git(root, "worktree", "list", "--porcelain", "-z")
    trees = [os.fsdecode(v[9:]) for v in data.split(b"\0") if v.startswith(b"worktree ")]
    if str(root) not in trees or not data.endswith(b"\0\0"):
        raise ValueError("Incomplete worktree list")
    with directory(common) as fd:
        st = os.fstat(fd)
    return dict(repo=str(root), checkout=list(stamp(root.lstat())[:2]),
                uid=os.getuid(), user=pwd.getpwuid(os.getuid()).pw_name,
                git=[str(common), st.st_dev, st.st_ino], registry=hashlib.sha256(data).hexdigest(),
                worktrees=trees, namespace=os.readlink("/proc/self/ns/mnt"),
                host=os.uname().nodename)


def mounts():
    def unescape(value):
        return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)

    result = {}
    for line in (PROC / "self/mountinfo").read_text(errors="surrogateescape").splitlines():
        head, tail = line.split(" - ", 1)
        fields = head.split()
        result[Path(unescape(fields[4]))] = (fields[0], tail.split()[0], unescape(fields[3]))
    if Path("/") not in result:
        raise ValueError("Incomplete mount table")
    return result


def mount_for(p, table):
    return next(x for x in (p, *p.parents) if x in table)


def disks(paths, table):
    """One reading per device. Coalesce a possible overlay/bind alias, never sum disks."""
    result, seen = [], {}
    for path in sorted({mount_for(Path(x), table) for x in paths}, key=lambda p: (len(p.parts), str(p))):
        dev = path.stat().st_dev
        if dev in seen:
            seen[dev]["mounts"].append(str(path))
            continue
        v = os.statvfs(path)
        size = v.f_blocks * v.f_frsize
        alias = next((d for d in result if d["capacity"] == size and d["overlay"]
                      and table[path][1] not in {"overlay", "tmpfs"}), None)
        if alias:
            alias["mounts"].append(str(path))
            alias["possible_alias"] = True
            seen[dev] = alias
        else:
            seen[dev] = dict(mounts=[str(path)], device=dev, capacity=size,
                             free=v.f_bavail * v.f_frsize, overlay=table[path][1] == "overlay")
            result.append(seen[dev])
    return result


def memory():
    result = {"oom_kill": None, "available_bytes": None}
    for name in ("current", "max"):
        try:
            result["cgroup_" + name] = int(Path("/sys/fs/cgroup/memory." + name).read_text())
        except (OSError, ValueError):
            result["cgroup_" + name] = None
    try:
        fields = dict(line.split() for line in Path("/sys/fs/cgroup/memory.events").read_text().splitlines())
        result["oom_kill"] = int(fields["oom_kill"])
    except (OSError, KeyError, ValueError):
        pass
    try:
        mem = (PROC / "meminfo").read_text()
        result["available_bytes"] = int(re.search(r"MemAvailable:\s+(\d+)", mem)[1]) * 1024
    except (TypeError, OSError):
        pass
    return result


def pids():
    return [p for p in PROC.iterdir() if p.name.isdigit() and int(p.name) != os.getpid()]


def container_paths(procs):
    """Read only otherwise inaccessible root process paths in a Docker dev container.

    No cached credentials, shell, project paths, scripts or mutations run under sudo.
    """
    if (not Path("/.dockerenv").is_file() or os.environ.get("GITNEXUS_CLEANUP_NO_SUDO")
            or any(proc.parent != Path("/proc") or not proc.name.isdecimal() or
                   not re.search(rb"(?m)^Uid:\s+0\s+0\s+0\s+0$", (proc / "status").read_bytes())
                   for proc in procs)):
        raise PermissionError
    sudo = ["/usr/bin/sudo", "-n", "-k", "--"]
    opts = dict(cwd="/", env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=4)
    files = subprocess.check_output([*sudo, "/usr/bin/find",
        *(proc / key for proc in procs for key in ("cwd", "fd")),
        "-maxdepth", "1", "-type", "l", "-printf", r"%p\0%l\0"], **opts).split(b"\0")
    if files.pop() or len(files) % 2:
        raise ValueError("Incomplete descriptor data")
    links = {Path(os.fsdecode(f)): os.fsdecode(to) for f, to in zip(files[::2], files[1::2])}
    maps = subprocess.check_output([*sudo, "/usr/bin/grep", "-aHo", "/.*", "--",
                                    *(proc / "maps" for proc in procs)], **opts)
    return links, maps.splitlines()


def activity(roots):
    """Probe even sleeping processes. A permission gap invalidates a negative result."""
    busy, locks = {str(r): set() for r in roots}, set()
    complete = (PROC / "self").is_dir() and not re.search(
        rb"\bhidepid=(?!0\b|off\b)", (PROC / "mounts").read_bytes())
    prefixes = tuple(r + "/" for r in busy)

    def record(path, kind, pid):
        path = path.removesuffix(" (deleted)")
        if path in busy or path.startswith(prefixes):
            while path:
                if path in busy:
                    busy[path].add(f"{kind} pid {pid}")
                path = path.rpartition("/")[0]

    def arguments(proc, cwd):
        # Match queued programs without returning arguments or reading environments.
        for arg in (proc / "cmdline").read_bytes().split(b"\0"):
            value = os.fsdecode(arg)
            arg = value.partition("=")[2] if value.startswith("--") else value
            if "/" in arg or arg.startswith("."):
                record(os.path.normpath(os.path.join(cwd, arg)), "queued", proc.name)
                if " " in arg or "\n" in arg:
                    for root in busy:
                        if root in arg:
                            busy[root].add(f"queued pid {proc.name}")

    gaps = []
    for proc in pids():
        try:
            fields = (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()
            if fields[0] == b"Z":
                continue
            cwd = os.readlink(proc / "cwd")
            record(cwd, "cwd", proc.name)
            for f in (proc / "fd").iterdir():
                try:
                    record(os.readlink(f), "open", proc.name)
                except FileNotFoundError:  # descriptor closed
                    continue
            with (proc / "maps").open("rb") as lines:
                for line in lines:
                    cols = line.split(None, 5)
                    if len(cols) == 6 and cols[5].startswith(b"/"):
                        record(os.fsdecode(cols[5].rstrip(b"\n")).replace(r"\012", "\n"), "map", proc.name)
            arguments(proc, cwd)
        except PermissionError:
            gaps.append(proc)
        except (OSError, IndexError):
            if proc.exists():
                complete = False
    if gaps:
        try:
            links, maps = container_paths(gaps)
            for proc in gaps:
                arguments(proc, links[proc / "cwd"])
            for key, path in links.items():
                if not path:
                    raise ValueError("Unreadable descriptor")
                record(path, "cwd" if key.name == "cwd" else "open", key.parts[2])
            for line in maps:
                key, path = line.split(b":", 1)
                record(os.fsdecode(path).replace(r"\012", "\n"), "map", Path(os.fsdecode(key)).parts[2])
        except (OSError, IndexError, ValueError, KeyError, subprocess.SubprocessError):
            complete = False
    for line in (PROC / "locks").read_bytes().splitlines():
        match = re.search(rb"\b([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)\b", line)
        if not match:
            complete = False
        else:
            locks.add((os.makedev(int(match[1], 16), int(match[2], 16)), int(match[3])))
    return busy, locks, complete


def stamp(s):
    return (s.st_dev, s.st_ino, s.st_uid, s.st_gid, s.st_mode, s.st_nlink,
            s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_blocks * 512)


def scan(path, table, budget, *, npx=False):
    """Metadata only, directory-relative, never descend into mounts or links."""
    entries, problems, links = {}, set(), {}
    with directory(path) as fd:
        device = os.fstat(fd).st_dev

        def visit(parent, name, rel):
            if budget[0] <= 0 or len(rel.parts) > 80:
                problems.add("inspection budget reached")
                return
            budget[0] -= 1
            s = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if (path / rel) in table or s.st_dev != device:
                problems.add("mount boundary")
                return
            entries[str(rel)] = stamp(s)
            if s.st_uid != os.getuid():
                problems.add("foreign owner")
            if stat.S_ISLNK(s.st_mode):
                link = os.readlink(name, dir_fd=parent)
                dest = Path(os.path.normpath(path / rel.parent / link))
                if not npx or os.path.isabs(link) or not dest.is_relative_to(path / "node_modules"):
                    problems.add("symlink")
            elif stat.S_ISREG(s.st_mode):
                key = s.st_dev, s.st_ino
                links[key] = links.get(key, s.st_nlink) - 1
            elif stat.S_ISDIR(s.st_mode):
                child = os.open(name, DIR, dir_fd=parent)
                try:
                    if stamp(os.fstat(child)) != stamp(s):
                        raise ValueError("Changed while inspecting")
                    with os.scandir(child) as items:
                        for item in items:
                            visit(child, item.name, rel / item.name)
                            if "inspection budget reached" in problems:
                                break
                    if stamp(os.fstat(child)) != stamp(s):
                        raise ValueError("Changed while inspecting")
                finally:
                    os.close(child)
            else:
                problems.add("special file")
        visit(fd, ".", Path("."))
    if any(links.values()):
        problems.add("external hard link")
    return entries, problems
