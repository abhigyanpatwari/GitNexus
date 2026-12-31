"""Read-only Linux probes. Never return command lines, file contents or environment."""
import errno
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shlex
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


def read_plan(value):
    """Read a regular, bounded plan from the reviewer's own private directory."""
    path = absolute(Path.cwd() / value)
    if path.parent.is_symlink():
        raise ValueError("Choose the original review directory")
    parent = Path(os.path.realpath(path.parent, strict=True))
    with directory(parent) as fd:
        st = os.fstat(fd)
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError("Keep the plan in a private directory")
        source = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        if source.st_uid != os.getuid() or source.st_nlink != 1 or not stat.S_ISREG(source.st_mode):
            raise ValueError("Expected an owned review file")
    return json.loads(small(parent / path.name, 16 * 1024 * 1024))


def git(repo, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    if os.environ.get("GIT_CONFIG_NOSYSTEM") == "1":
        env["GIT_CONFIG_NOSYSTEM"] = "1"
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
    return {"repo": str(root), "checkout": list(stamp(root.lstat())[:2]),
            "uid": os.getuid(), "user": pwd.getpwuid(os.getuid()).pw_name,
            "git": [str(common), st.st_dev, st.st_ino], "registry": hashlib.sha256(data).hexdigest(),
            "worktrees": trees, "namespace": os.readlink("/proc/self/ns/mnt"),
            "host": os.uname().nodename}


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
    """Measure each device once. Preserve uncertain alias readings without summing them."""
    result, seen = [], {}
    for path in sorted({mount_for(Path(x), table) for x in paths}, key=lambda p: (len(p.parts), str(p))):
        dev = path.stat().st_dev
        if dev in seen:
            seen[dev]["mounts"].append(str(path))
            continue
        v = os.statvfs(path)
        size = v.f_blocks * v.f_frsize
        sample = {"mounts": [str(path)], "device": dev, "capacity": size,
                  "free": v.f_bavail * v.f_frsize, "overlay": table[path][1] == "overlay"}
        seen[dev] = sample
        alias = next((d for d in result if d["capacity"] == size and d["overlay"]
                      and table[path][1] not in {"overlay", "tmpfs"}), None)
        if alias:
            alias.setdefault("possible_aliases", []).append(sample)
        else:
            result.append(sample)
    return result


def memory_group():
    """Resolve our cgroup v2 membership relative to the mount visible in this namespace."""
    members = (PROC / "self/cgroup").read_text().splitlines()
    group = absolute(next(line[3:] for line in members if line.startswith("0::")))
    for mount, (_, kind, root) in mounts().items():
        if kind != "cgroup2" or not group.is_relative_to(root):
            continue
        directory = mount / group.relative_to(root)
        with (directory / "cgroup.procs").open() as processes:
            if any(line.strip() == str(os.getpid()) for line in processes):
                return directory
    raise ValueError("Unknown memory cgroup")


def memory():
    result = {"oom_kill": None, "available_bytes": None, "cgroup_current": None, "cgroup_max": None}
    try:
        group = memory_group()
        result["group"] = list(stamp(group.stat())[:2])
        events = (group / "memory.events").read_text().splitlines()
        fields = dict(map(str.split, events))
        result["oom_kill"] = int(fields["oom_kill"])
    except (OSError, KeyError, StopIteration, ValueError):
        result["oom_kill"] = None
    else:
        for name in ("current", "max"):
            try:
                result["cgroup_" + name] = int((group / ("memory." + name)).read_text())
            except (OSError, ValueError):
                continue  # Includes the unlimited "max" value.
    try:
        mem = (PROC / "meminfo").read_text()
        result["available_bytes"] = int(re.search(r"MemAvailable:\s+(\d+)", mem)[1]) * 1024
    except (TypeError, OSError):
        result["available_bytes"] = None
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
    opts = {"cwd": "/", "env": {"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
            "stdin": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "timeout": 4}
    files = subprocess.check_output([*sudo, "/usr/bin/find",
        *(proc / key for proc in procs for key in ("cwd", "fd")),
        "-maxdepth", "1", "-type", "l", "-printf", r"%p\0%l\0"], **opts).split(b"\0")
    if files.pop() or len(files) % 2:
        raise ValueError("Incomplete descriptor data")
    links = {Path(os.fsdecode(f)): os.fsdecode(to) for f, to in zip(files[::2], files[1::2])}
    maps = subprocess.check_output([*sudo, "/usr/bin/grep", "-aHo", "/.*", "--",
                                    *(proc / "maps" for proc in procs)], **opts)
    return links, maps.splitlines()


class ProcessPaths:
    """Keep only the type of match and PID. Never retain raw process arguments."""

    def __init__(self, roots):
        self.busy = {str(r): set() for r in roots}
        self.prefixes = tuple(r + "/" for r in self.busy)

    def record(self, path, kind, pid):
        path = path.removesuffix(" (deleted)")
        if path in self.busy or path.startswith(self.prefixes):
            while path:
                if path in self.busy:
                    self.busy[path].add(f"{kind} pid {pid}")
                path = path.rpartition("/")[0]

    def arguments(self, proc, cwd):
        for raw in (proc / "cmdline").read_bytes().split(b"\0"):
            value = os.fsdecode(raw)
            self.queued_path(value, cwd, proc.name)
            if self.busy and ("/" in value or " " in value):
                self.embedded_paths(value, cwd, proc.name)

    def queued_path(self, word, cwd, pid):
        if not word or not self.busy:
            return
        self.reference(cwd, word, pid)
        if "=" in word:
            self.reference(cwd, word.partition("=")[2], pid)
        if re.match(r"^-[a-zA-Z].", word):
            self.reference(cwd, word[2:].removeprefix("="), pid)

    def reference(self, cwd, word, pid):
        path = os.path.join(cwd, word)
        self.record(os.path.normpath(path), "queued", pid)
        # Resolve only for activity, never to choose a deletion target. Keep
        # symlink/.. ordering and match a queued output that doesn't exist yet.
        try:
            resolved = os.path.realpath(path, strict=True)
        except (FileNotFoundError, NotADirectoryError) as exc:
            resolved = exc.filename
        except OSError as exc:
            if exc.errno == errno.ENAMETOOLONG:  # e.g. an entire shell script
                return
            raise  # A loop or permission gap makes inspection incomplete.
        self.record(resolved, "queued", pid)

    def embedded_paths(self, arg, cwd, pid):
        # Match literal references even in a partially quoted script. Then tokenize
        # quoted paths without executing, expanding or retaining any shell input.
        for root, active in self.busy.items():
            if root in arg or (os.path.basename(root) in arg and os.path.relpath(root, cwd) in arg):
                active.add(f"queued pid {pid}")
        if not re.search(r"""[\s;&|'"\\]""", arg):
            return
        lexer = shlex.shlex(arg, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        try:
            for word in lexer:
                self.queued_path(word, cwd, pid)
        except ValueError:
            for word in arg.split():
                self.queued_path(word, cwd, pid)

    def process(self, proc):
        fields = (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()
        if fields[0] == b"Z":
            return
        cwd = os.readlink(proc / "cwd")
        self.record(cwd, "cwd", proc.name)
        for f in (proc / "fd").iterdir():
            try:
                self.record(os.readlink(f), "open", proc.name)
            except FileNotFoundError:
                continue  # Descriptor closed.
        with (proc / "maps").open("rb") as lines:
            for line in lines:
                cols = line.split(None, 5)
                if len(cols) == 6 and cols[5].startswith(b"/"):
                    path = os.fsdecode(cols[5].rstrip(b"\n")).replace(r"\012", "\n")
                    self.record(path, "map", proc.name)
        self.arguments(proc, cwd)

    def container_processes(self, gaps):
        links, maps = container_paths(gaps)
        for proc in gaps:
            self.arguments(proc, links[proc / "cwd"])
        for key, path in links.items():
            if not path:
                raise ValueError("Unreadable descriptor")
            self.record(path, "cwd" if key.name == "cwd" else "open", key.parts[2])
        for line in maps:
            key, path = line.split(b":", 1)
            self.record(os.fsdecode(path).replace(r"\012", "\n"), "map", Path(os.fsdecode(key)).parts[2])


def locked_inodes():
    locks = set()
    for line in (PROC / "locks").read_bytes().splitlines():
        match = re.search(rb"\b([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)\b", line)
        if not match:
            return locks, False
        locks.add((os.makedev(int(match[1], 16), int(match[2], 16)), int(match[3])))
    return locks, True


def activity(roots):
    """Probe even sleeping processes. A permission gap invalidates a negative result."""
    paths = ProcessPaths(roots)
    complete = (PROC / "self").is_dir() and not re.search(
        rb"\bhidepid=(?!0\b|off\b)", (PROC / "mounts").read_bytes())
    gaps = []
    for proc in pids():
        try:
            paths.process(proc)
        except PermissionError:
            gaps.append(proc)
        except (OSError, IndexError):
            if proc.exists():
                complete = False
    if gaps:
        try:
            paths.container_processes(gaps)
        except (OSError, IndexError, ValueError, KeyError, subprocess.SubprocessError):
            complete = False
    locks, known = locked_inodes()
    return paths.busy, locks, complete and known


def stamp(s):
    return (s.st_dev, s.st_ino, s.st_uid, s.st_gid, s.st_mode, s.st_nlink,
            s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_blocks * 512)


class TreeScan:
    def __init__(self, path, table, budget, npx, recorded):
        self.path, self.mounts, self.budget, self.npx = path, table, budget, npx
        self.entries, self.problems, self.links = {}, set(), {}
        self.recorded, self.log_targets = recorded, set()

    def link(self, parent, name, rel):
        raw = os.readlink(name, dir_fd=parent)
        folder = self.path / rel.parent
        # Only the link itself is unlinked. Its sibling must appear in this same
        # scan as an ordinary file, never a directory or a second symlink.
        if (self.recorded and name == "latest.log" and Path(raw).parent in {Path("."), folder}
                and Path(raw).name.endswith(".log")):
            self.log_targets.add(str(rel.parent / Path(raw).name))
            return
        dest = Path(os.path.normpath(folder / raw))
        if not self.npx or os.path.isabs(raw) or not dest.is_relative_to(self.path / "node_modules"):
            self.problems.add("symlink")

    def visit(self, parent, name, rel, device):
        if self.budget[0] <= 0 or len(rel.parts) > 80:
            self.problems.add("inspection budget reached")
            return
        self.budget[0] -= 1
        st = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if (self.path / rel) in self.mounts or st.st_dev != device:
            self.problems.add("mount boundary")
            return
        self.entries[str(rel)] = stamp(st)
        if st.st_uid != os.getuid():
            self.problems.add("foreign owner")
        if stat.S_ISLNK(st.st_mode):
            self.link(parent, name, rel)
        elif stat.S_ISREG(st.st_mode):
            key = st.st_dev, st.st_ino
            self.links[key] = self.links.get(key, st.st_nlink) - 1
        elif stat.S_ISDIR(st.st_mode):
            self.children(parent, name, rel, st)
        else:
            self.problems.add("special file")

    def children(self, parent, name, rel, st):
        child = os.open(name, DIR, dir_fd=parent)
        try:
            if stamp(os.fstat(child)) != stamp(st):
                raise ValueError("Changed while inspecting")
            with os.scandir(child) as items:
                for item in items:
                    self.visit(child, item.name, rel / item.name, st.st_dev)
                    if "inspection budget reached" in self.problems:
                        break
            if stamp(os.fstat(child)) != stamp(st):
                raise ValueError("Changed while inspecting")
        finally:
            os.close(child)


def scan(path, table, budget, *, npx=False, recorded=False):
    """Metadata only, directory-relative, never descend into mounts or links."""
    tree = TreeScan(path, table, budget, npx, recorded)
    with directory(path) as fd:
        tree.visit(fd, ".", Path("."), os.fstat(fd).st_dev)
    if any(tree.links.values()):
        tree.problems.add("external hard link")
    if any(key not in tree.entries or not stat.S_ISREG(tree.entries[key][4]) for key in tree.log_targets):
        tree.problems.add("symlink")
    return tree.entries, tree.problems
