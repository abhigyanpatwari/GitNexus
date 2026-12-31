#!/usr/bin/env python3
"""GitNexus run inventory and exact-plan cleanup. Linux, Python 3.10+, stdlib."""
import argparse
from collections import Counter
from contextlib import contextmanager
import ctypes
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

import probe as p

HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
# Create runs in a private parent. The system temp roots are only legacy inventory locations.
BASES = (HOME / ".gitnexus-test-runs", Path("/") / "tmp", Path("/var") / "tmp")
NPX = HOME / ".npm/_npx"
WORKTREES = ".worktrees"
RECEIPT = "run.json"
NEXT_RECEIPT = "next.json"
PACKAGE = "package.json"
NO_VISIBILITY = "process inspection incomplete"
SHARED = "other users of mounted volume unknown"
DOCKER_IDENTITY = ("repo", "uid", "user", "checkout", "namespace", "host")
QUEUE_SUFFIXES = (".queued", ".pending")
FAILED_SUFFIX = ".failed"
PROTECTED = {".git", ".gitnexus", ".codex", ".claude", ".agents", ".ssh", ".npmrc",
             ".gitmodules", WORKTREES, ".gn-queue", ".env", "AGENTS.override.md",
             ".cursor", ".history", ".context", ".claude-mem", ".config", ".local"}
READY = {"source.ready", "deps.ready", "backend.ready"}
COPY = re.compile(r"src|source|paired|test-copy(?:-[\w.-]+)?|runtime(?:-[\w.-]+)?")
PAYLOAD = re.compile(r"(?:\d+-)?[0-9a-f]{8,128}(?:\.json|\.bin)?|\d+-expiry", re.ASCII)
CACHE_DIR = re.compile(r"v\d[\w.-]*|[0-9a-f]{2}|(?:index-v|content-v|sha)\d+|tmp", re.ASCII)
PENDING = {*QUEUE_SUFFIXES, "queued", "pending", ".running", "running", ".retry",
           "queue.pending", "retry.pending", "failed", FAILED_SUFFIX, "oom", "interrupted"}
ERRORS = (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.SubprocessError)


def within(x, y):
    return x == y or y in x.parents


def legacy_root(root, repo):
    if root.parent in BASES:
        return bool(re.fullmatch(r"gitnexus-[\w.' -]+", root.name))
    area = repo / WORKTREES
    if root != area and within(root, area):
        parts = root.relative_to(area).parts
        return len(parts) >= 2 and bool(re.fullmatch(r"(?:deliver|cpp-\d+)-evidence", parts[0], re.ASCII))
    return False


def scope(path, finished, repo):
    for root in [path, *path.parents]:
        if root.parent == NPX:
            return root, "npx"
        if root.parent in BASES and root.name.startswith("gitnexus-test-"):
            with p.directory(root) as fd:
                if RECEIPT in os.listdir(fd):
                    return root, "run"
        if root in finished and legacy_root(root, repo):
            return root, "legacy"
    return path, "unknown"


def boundary(path, root, kind, target, table):
    repo = Path(target["repo"])
    base = repo if within(path, repo) else Path("/")
    if kind == "npx":
        base = NPX.parent
    if root.parent in BASES:
        base = root.parent
    mount = p.mount_for(path, table)
    # The dev container itself mounts the checkout and npm home as named volumes.
    # Only eligible leaves on their own filesystem qualify. Never touch a mount root.
    selected = {repo, NPX.parent}
    return (mount != p.mount_for(base, table)
            or ("/volumes/" in table[mount][2] and mount not in selected)
            or any(within(Path(m), path) or (within(path, Path(m)) and Path(m) not in selected)
                   for m in target.get("volumes", [])))


def cache_name(path, uid):
    return (path.name in {f"tsx-cache-{uid}", f"gitnexus-analyzer-identity-{uid}",
                          "node-compile-cache"} or path.parts[-2:] == ("only-installed-cache", "_cacache"))


def protected_path(path, repo, kind, trees):
    if any(within(Path(w), path) or (w != str(repo) and within(path, Path(w))) for w in trees):
        return "registered worktree"
    if kind == "unknown":
        return "no verified GitNexus run or package receipt"
    parts = set(path.parts)
    if (parts & (PROTECTED - {WORKTREES}) or "node_modules" in parts
            or (kind != "npx" and parts & {".npm", ".cache", ".venv", ".bun"})):
        return "protected state or dependencies"
    if within(path, repo) and (not within(path, repo / WORKTREES) or
                              p.git(repo, "--literal-pathspecs", "ls-files", "-z", "--", path)):
        return "checkout or tracked files"
    return None


def npx_gate(path, root, names):
    package = p.metadata(root / PACKAGE)
    if (path != root or not re.fullmatch("[0-9a-f]{16}", root.name)
            or names - {"node_modules", "package-lock.json", PACKAGE}
            or list(package.get("dependencies", {})) != ["gitnexus"]
            or any(package.get(key) for key in ("devDependencies", "optionalDependencies", "workspaces"))
            or p.metadata(root / "node_modules/gitnexus" / PACKAGE).get("name") != "gitnexus"):
        return "keep", "shared or unrelated npm package"
    return "remove", "dedicated GitNexus npx install"


def run_gate(path, root, target):
    run = p.metadata(root / RECEIPT)
    if (run.get("worktree") != target["repo"] or run.get("owner") != target["uid"]
            or run.get("id") != root.name or run.get("git") != target["git"]
            or run.get("status") != "passed" or run.get("exit_code") != 0 or run.get("incomplete")
            or run.get("cgroup_oom_kills") != 0):
        return "keep", "run incomplete, failed, interrupted, or unverified"
    if path != root / "outputs" or run["output_identity"] != list(p.stamp(path.lstat())[:2]):
        return "keep", "outside recorded output or replaced"
    with p.directory(root / "queue") as queue:
        if os.listdir(queue):
            return "keep", "queued steps"
    return "remove", "recorded successful test output"


def retry_reason(path, stop):
    for parent in path.parents:
        if parent == stop:
            break
        with p.directory(parent) as fd:
            names = set(os.listdir(fd))
        if names & (READY | PENDING | {".git", "SKILL.md", RECEIPT}) or any(
                name.endswith(QUEUE_SUFFIXES) for name in names):
            return "setup, retry or queued work must stay together"
        exits = (n for n in names if n.endswith((".exit", ".exitcode", "exit-code", "exit_code")))
        if any(p.small(parent / n, 24).strip() != b"0" for n in exits):
            return "unsuccessful step or unknown retry state"
    return None


def gate(path, root, kind, target, archive):
    """Check provenance independently of the plan's requested action."""
    repo = Path(target["repo"])
    if reason := protected_path(path, repo, kind, target["worktrees"]):
        return "keep", reason
    with p.directory(root) as fd:
        st = os.fstat(fd)
        forbidden = 0o077 if kind == "run" else 0o022
        if st.st_uid != os.getuid() or st.st_mode & forbidden:
            return "keep", "untrusted run directory owner or mode"
        if kind == "npx":
            return npx_gate(path, root, set(os.listdir(fd)))
    if kind == "run":
        return run_gate(path, root, target)
    if kind != "legacy" or root == path:
        return "keep", "run root is not disposable"
    stop = repo / WORKTREES if within(root, repo) else root.parent
    if reason := retry_reason(path, stop):
        return "keep", reason
    if path in archive and COPY.fullmatch(path.name):
        return "archive", "finished test copy, verified Mac archive required"
    if cache_name(path, target["uid"]):
        return "remove", "known cache in verified finished run"
    return "keep", "outside the disposable allowlist"


def protected_name(entry, kind, entries):
    name = entry.name
    if (name in PROTECTED | PENDING | READY or name.startswith(".env.")
            or name.endswith((*QUEUE_SUFFIXES, ".pem", ".key"))):
        return "protected metadata, queued work or retry markers"
    if kind != "npx" and name in {"node_modules", "handoff", ".npm"}:
        return "skill, handoff, dependency or shared cache"
    if kind == "legacy" and name == "lbug" and source_folder(str(entry), entries):
        return None
    if kind == "legacy" and (name in {"lbug", "gitnexus.json", "registry.json", RECEIPT}
            or name.endswith((".log", ".trace", ".har", ".webm", ".zip", ".png", ".exit", ".exitcode"))):
        return "possible failure evidence"
    return None


def source_folder(rel, entries):
    """Distinguish GitNexus's tracked lbug adapter sources from a graph store."""
    if rel not in {"gitnexus/src/core/lbug", "src/core/lbug", "core/lbug"}:
        return False
    prefix = rel + "/"
    return prefix + "conn-lock.ts" in entries and all(
        stat.S_ISREG(s[4]) and name.endswith(".ts") for name, s in entries.items() if name.startswith(prefix)
    )


def cache_entry(path, rel, mode):
    if stat.S_ISDIR(mode):
        if rel == "node-compile-cache" and path.name == f"gitnexus-analyzer-identity-{os.getuid()}":
            return True
        return CACHE_DIR.fullmatch(Path(rel).name)
    return PAYLOAD.fullmatch(Path(rel).name)


def packaged_skill(path, rel, repo):
    return (rel.startswith("node_modules/gitnexus/skills/")
            and p.small(path / rel, 524288) == p.small(repo / Path(rel).relative_to("node_modules"), 524288))


def blocked(entries, kind, cache, path, repo):
    for rel, stamp in entries.items():
        entry = Path(rel)
        if kind == "legacy" and not cache and stat.S_ISREG(stamp[4]) and stamp[5] > 1:
            return "archive cannot preserve hard links"
        if reason := protected_name(entry, kind, entries):
            return reason
        if entry.name == "SKILL.md" and (kind != "npx" or not packaged_skill(path, rel, repo)):
            return "skill draft or modified package skill"
        if cache and rel != "." and not cache_entry(path, rel, stamp[4]):
            return "unrecognized cache content"
    return None


def discover_entry(base, name):
    path = base / name
    if base == NPX:
        try:
            deps = p.metadata(path / PACKAGE).get("dependencies", {})
            return path if "gitnexus" in deps else None
        except ERRORS:
            return None  # Unverified npm packages are outside discovery scope.
    if base not in BASES:
        return path
    if not name.startswith("gitnexus-"):
        return None
    if not name.startswith("gitnexus-test-"):
        return path
    try:
        if p.metadata(path / RECEIPT).get("id") != name:
            return path
        with p.directory(path) as run:
            if set(os.listdir(run)) == {"queue", RECEIPT}:
                return None
        with p.directory(path / "outputs"):
            return path / "outputs"
    except ERRORS:
        return path  # Inventory the unverified root, never assume it's disposable.


def discover(target):
    repo = Path(target["repo"])
    roots = {Path(w) for w in target["worktrees"] if w != str(repo)}
    for base in (repo / WORKTREES, *BASES, NPX):
        try:
            with p.directory(base) as fd:
                names = os.listdir(fd)
        except FileNotFoundError:
            continue  # This optional location has never been used.
        for name in names:
            if path := discover_entry(base, name):
                roots.add(path)
    return sorted(roots)


def inventory_path(path, target):
    if within(path, Path(target["repo"]) / WORKTREES) or str(path) in target["worktrees"]:
        return True
    return any(base in path.parents and path.relative_to(base).parts[0].startswith("gitnexus-")
               for base in BASES)


def skip_tree(path, root, kind, target, table, row, parents):
    if path == Path("/") or (kind == "unknown" and not inventory_path(path, target)):
        return "outside verified scope"
    with p.directory(path.parent) as fd:
        top = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
    row.update(owner=top.st_uid, newest_ns=max(top.st_mtime_ns, top.st_ctime_ns))
    if not stat.S_ISDIR(top.st_mode) or path in table:
        return "mount, symlink or non-directory"
    if boundary(path, root, kind, target, table):
        return "mount or Docker volume"
    if any(parent in parents for parent in path.parents):
        return "overlap with an inventoried parent"
    return None


def measure(row, path, root, mount, entries, seen):
    newest, latest = max(entries.items(), key=lambda x: max(x[1][7:9]))
    sizes = {s[:2]: s[-1] for s in entries.values()}
    row.update(entries=len(entries), allocated_bytes=sum(sizes.values()),
               counted_bytes=sum(v for k, v in sizes.items() if k not in seen),
               newest_ns=max(latest[7:9]), newest_path=str(path / newest),
               fingerprint=p.digest([entries, mount, p.stamp(root.lstat())[:3]]))
    seen.update(sizes)
    return sizes.keys()


def retention_reason(row, root, kind, issues, instant):
    if SHARED in row["activity"]:
        return SHARED
    if NO_VISIBILITY in row["activity"]:
        return NO_VISIBILITY
    if row["activity"]:
        return "process activity or file lock"
    if issues:
        return ", ".join(sorted(issues))
    if instant:
        return None
    if kind == "run" and p.metadata(root / RECEIPT).get("output_fingerprint") != row["fingerprint"]:
        return "changed since the run ended"
    min_age = 604800 if kind == "npx" else 3600
    if time.time_ns() - row["newest_ns"] < min_age * 10**9:
        return "recent nested change"
    return None


def classify(row, path, job, decision, entries, issues, repo, instant):
    root, kind = job
    action, reason = decision
    if action == "keep":
        row["reason"] = reason
        return
    retain = retention_reason(row, root, kind, issues, path == instant)
    if not retain:
        retain = blocked(entries, kind, kind == "legacy" and action == "remove", path, repo)
    if retain:
        row["reason"] = retain
    else:
        row.update(action=action, reason=reason)


def volume_visible(path, target, table):
    """Local /proc covers private storage. Verify other consumers of separate container mounts."""
    mount = p.mount_for(path, table)
    if mount == Path("/"):
        return True
    docker = target.get("docker", {})
    if (docker or "/volumes/" in table[mount][2] or Path("/.dockerenv").exists()
            or Path("/run/.containerenv").exists()):
        return str(mount) in docker.get("exclusive", [])
    return True


def record_activity(row, issues, locked, visible):
    if not row["inspected"]:
        row["activity"].append(NO_VISIBILITY)
    if not visible:
        row.update(inspected=False)
        row["activity"].append(SHARED)
    if locked:
        row["activity"].append("file lock or waiter")
    if issues & {"inspection budget reached", "mount boundary"}:
        row.update(inspected=False, lower_bound=True)


def inspect(target, paths, finished, archives, *, instant=None):
    table = p.mounts()
    scopes = {}
    for path in paths:
        try:
            scopes[path] = scope(path, finished, Path(target["repo"]))
        except ERRORS:
            scopes[path] = path, "unknown"
    busy, locks, complete = p.activity({r for r, _ in scopes.values()})
    remaining, seen, rows = p.LIMIT, set(), []
    single, parents = {}, set()
    ordered = sorted(scopes, key=lambda x: (len(x.parts), str(x)))
    for index, path in enumerate(ordered):
        root, kind = scopes[path]
        row = {"path": str(path), "owner": None, "newest_ns": None, "allocated_bytes": None,
               "activity": sorted(busy[str(root)]), "action": "keep", "inspected": complete,
               "reason": "inspection incomplete"}
        rows.append(row)
        try:
            if reason := skip_tree(path, root, kind, target, table, row, parents):
                row["reason"] = reason
                continue
            decision = gate(path, root, kind, target, archives)
            quota = remaining // (len(ordered) - index)
            budget = [quota]
            entries, issues = p.scan(path, table, budget, npx=kind == "npx", recorded=kind == "run")
            remaining -= quota - budget[0]
            if not entries:
                row.update(inspected=False, reason="inspection budget reached")
                continue
            keys = measure(row, path, root, table[p.mount_for(path, table)], entries, seen)
            record_activity(row, issues, locks & keys, volume_visible(path, target, table))
            if len(paths) == 1:
                single = entries
            classify(row, path, scopes[path], decision, entries, issues, Path(target["repo"]), instant)
        except FileNotFoundError:
            row.update(inspected=False, reason="missing path or proof")
        except ERRORS:
            row.update(inspected=False, reason="inspection incomplete or unsafe path")
        finally:
            parents.add(path)
    return rows, single


def plan(target, paths, finished=(), archives=()):
    if finished and not (paths or archives):
        raise ValueError("Name specific candidates for the finished job")
    paths = sorted(set(paths) | set(archives)) or discover(target)
    siblings = neighbours(target, paths, finished)
    rows, _ = inspect(target, paths, finished, archives)
    result = {"target": target, "created_ns": time.time_ns(), "finished": sorted(map(str, finished)),
              "siblings": sorted(map(str, siblings)),
              "items": rows, "disks": p.disks([target["repo"], *paths], p.mounts()), "memory": p.memory(),
              "counted_bytes": sum(x.get("counted_bytes", 0) for x in rows)}
    result["id"] = p.digest(result)
    return result


class RecheckFailed(ValueError):
    """A safe, specific reason to retain an item. Never relay raw exceptions."""


def recheck(target, plan, item, instant=None):
    path = p.absolute(item["path"])
    if target != plan["target"] or p.identity(target["repo"]) != {k: v for k, v in target.items()
                                                               if k not in {"docker", "volumes"}}:
        raise RecheckFailed("checkout or worktree registry changed")
    finished = list(map(p.absolute, plan["finished"]))
    archives = [path] if item["action"] == "archive" else []
    rows, entries = inspect(target, [path], finished, archives, instant=instant)
    current = rows[0]
    if current["action"] not in ("remove", "archive"):
        raise RecheckFailed(current["reason"])
    if current["action"] != item["action"] or current["fingerprint"] != item.get("fingerprint"):
        raise RecheckFailed("candidate changed since review")
    root, kind = scope(path, finished, Path(target["repo"]))
    busy, locks, complete = p.activity([root])
    if not complete:
        raise RecheckFailed(NO_VISIBILITY)
    if busy[str(root)] or any(s[:2] in locks for s in entries.values()):
        raise RecheckFailed("new process activity or file lock")
    table = p.mounts()
    if not volume_visible(path, target, table):
        raise RecheckFailed(SHARED)
    if boundary(path, root, kind, target, table):
        raise RecheckFailed("mount or Docker volume changed")
    action, reason = gate(path, root, kind, target, archives)
    if action != item["action"]:
        raise RecheckFailed(reason)
    return entries


def check_node(parent, name, expected, unlinked):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    actual = p.stamp(st)
    prior = unlinked[actual[:2]]
    # Unlinking another reviewed name for the same inode updates nlink and ctime.
    if actual != expected and not (prior and actual[:5] == expected[:5]
            and actual[5] + prior == expected[5] and actual[6:8] == expected[6:8]):
        raise ValueError("Changed node")
    return st


def drop(parent, name, rel, entries, unlinked, removed):
    expected = entries[str(rel)]
    st = check_node(parent, name, expected, unlinked)
    if stat.S_ISDIR(st.st_mode):
        fd = os.open(name, p.DIR, dir_fd=parent)
        try:
            if p.stamp(os.fstat(fd)) != expected:
                raise ValueError("Directory changed")
            children = os.listdir(fd)
            if any(str(rel / n) not in entries for n in children):
                raise ValueError("New child")
            for child in children:
                drop(fd, child, rel / child, entries, unlinked, removed)
            if p.stamp(os.stat(name, dir_fd=parent, follow_symlinks=False))[:2] != expected[:2]:
                raise ValueError("Directory replaced")
            os.rmdir(name, dir_fd=parent)
            removed["names"] += 1
        finally:
            os.close(fd)
    else:
        os.unlink(name, dir_fd=parent)
        removed["names"] += 1
        unlinked[expected[:2]] += 1
        if st.st_nlink > 1:
            return
    removed["bytes"] += expected[-1]


def remove_exact(path, entries, removed):
    """Only unlink reviewed names relative to the validated directory descriptors."""
    if any(within(m, path) for m in p.mounts()):
        raise ValueError("Mount appeared")
    with p.directory(path.parent) as parent:
        drop(parent, path.name, Path("."), entries, Counter(), removed)


def approved(target, plan, approval):
    if (not approval or approval != plan.get("id") or plan["target"] != target
            or approval != p.digest({k: v for k, v in plan.items() if k != "id"})):
        raise ValueError("Wrong reviewed plan, project or container")


def neighbours(target, paths, finished):
    """Observe fresh output beside reviewed items. New names never enter the apply loop."""
    found = set()
    for parent in {path.parent for path in paths}:
        if not any(within(parent, root) and legacy_root(root, Path(target["repo"])) for root in finished):
            continue
        try:
            with p.directory(parent) as fd:
                for name in os.listdir(fd):
                    if COPY.fullmatch(name) or cache_name(parent / name, target["uid"]):
                        found.add(parent / name)
        except OSError:
            continue
    return found


def apply_one(target, plan, item, receipts, instant):
    path = p.absolute(item["path"])
    row = {"path": str(path), "result": "skipped", "reason": "missing, changed, busy or unsafe"}
    removed = {"names": 0, "bytes": 0}
    try:
        if item["action"] == "archive" and receipts.get(str(path)) != item["fingerprint"]:
            raise RecheckFailed("verified Mac archive missing")
        entries = recheck(target, plan, item, instant)
        remove_exact(path, entries, removed)
        row.update(result="removed", reason=item["reason"])
    except RecheckFailed as exc:
        row["reason"] = str(exc)
    except ERRORS:
        if removed["names"]:
            row.update(result="partial", reason="stopped during removal, inspect remaining files")
    row.update(removed_bytes=removed["bytes"], removed_names=removed["names"])
    return row


def remaining_output(current, original, results):
    fresh, left = [], []
    done = {r["path"] for r in results if r["result"] == "removed"}
    prior = {i["path"]: i for i in original}
    for row in current:
        if row["allocated_bytes"] is None:
            continue
        if row["path"] in done or row["fingerprint"] != prior.get(row["path"], {}).get("fingerprint"):
            fresh.append({"path": row["path"], "allocated_bytes": row["allocated_bytes"]})
            row.update(action="keep", reason="new or changed output needs a new review")
        elif row["action"] != "keep":
            row.update(action="keep", reason="check skipped item and obtain a fresh plan")
        left.append(row)
    return fresh, sorted(left, key=lambda r: -r["allocated_bytes"])[:5]


def device_readings(disks):
    for disk in disks:
        yield disk
        yield from disk.get("possible_aliases", [])


def apply(target, plan, approval, *, receipts=None, instant=None):
    approved(target, plan, approval)
    paths = [p.absolute(i["path"]) for i in plan["items"]]
    finished = list(map(p.absolute, plan["finished"]))
    siblings = set(map(p.absolute, plan.get("siblings", [])))
    before = p.disks([target["repo"], *paths], p.mounts())
    results = [apply_one(target, plan, item, receipts or {}, instant)
               for item in plan["items"] if item["action"] != "keep"]
    after = p.disks([target["repo"], *paths], p.mounts())
    previous = {d["device"]: d for d in device_readings(before)}
    for disk in device_readings(after):
        old = previous.get(disk["device"])
        disk["net_free_gain"] = disk["free"] - old["free"] if old else None
    added = neighbours(target, paths, finished) - siblings
    current, _ = inspect(target, [*paths, *added], finished, [])
    fresh, left = remaining_output(current, plan["items"], results)
    return {"results": results, "removed_bytes": sum(r["removed_bytes"] for r in results),
            "before": before, "after": after, "new_or_changed": fresh,
            "memory": p.memory(), "remaining": left}


def private_scratch(target):
    parent = BASES[0]
    if any(within(parent, Path(w)) for w in target["worktrees"]):
        raise ValueError("Scratch must be outside every worktree")
    parent.mkdir(mode=0o700, exist_ok=True)
    with p.directory(parent) as fd:
        st = os.fstat(fd)
        if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o700:
            raise ValueError("Scratch parent must be private and owned by the test user")
    root = Path(tempfile.mkdtemp(prefix="gitnexus-test-", dir=parent))
    (root / "queue").mkdir()
    out = root / "outputs"
    out.mkdir()
    for label in ("tmp", "results", "report", "inputs", "traces", "screenshots"):
        (out / label).mkdir()
    return root


def run_environment(root, isolated_index):
    out = root / "outputs"
    tmp = str(out / "tmp")
    env = os.environ.copy()
    env.update(TMPDIR=tmp, TMP=tmp, TEMP=tmp, GITNEXUS_TEST_OUTPUT=str(out),
               NODE_COMPILE_CACHE=str(out / "node-compile-cache"),
               GITNEXUS_TEST_QUEUE=str(root / "queue"),
               PLAYWRIGHT_HTML_OUTPUT_DIR=str(out / "report"), PLAYWRIGHT_HTML_OPEN="never")
    if isolated_index:
        (out / "identity").mkdir(mode=0o700)
        env.pop("GITNEXUS_STORAGE_ROOT", None)
        env.update(GITNEXUS_HOME=str(out / "home"), GITNEXUS_STORAGE_PATH=str(out / "index"),
                   GITNEXUS_EMBEDDING_RUNTIME_DIR=str(out / "embedding-runtime"),
                   GITNEXUS_SHARED_STORE="off", GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR=str(out / "identity"))
    return env


def publish_receipt(fd, run):
    file = os.open(NEXT_RECEIPT, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600, dir_fd=fd)
    owned = os.fstat(file)
    try:
        with os.fdopen(file, "w") as f:
            json.dump(run, f)
        os.replace(NEXT_RECEIPT, RECEIPT, src_dir_fd=fd, dst_dir_fd=fd)
    except OSError:
        # A transient full disk must not block every later receipt update.
        if os.path.samestat(owned, os.stat(NEXT_RECEIPT, dir_fd=fd, follow_symlinks=False)):
            os.unlink(NEXT_RECEIPT, dir_fd=fd)
        raise


def save_receipt(run):
    root = Path(run["receipt"]).parent
    try:
        with p.directory(root) as fd:
            publish_receipt(fd, run)
    except OSError:
        if "leader" not in run and "exit_code" not in run:
            raise
        run["incomplete"] = True


def direct_children():
    return set(map(int, Path("/proc/thread-self/children").read_bytes().split()))


@contextmanager
def worker_scope(run):
    """Collect orphans of this synchronous Linux launcher, even across setsid."""
    set_subreaper, get_subreaper = 36, 37  # Linux prctl
    old = ctypes.c_int()
    try:
        previous = direct_children()
        prctl = ctypes.CDLL(None).prctl
        if prctl(get_subreaper, ctypes.byref(old), 0, 0, 0) or prctl(set_subreaper, 1, 0, 0, 0):
            raise OSError("Cannot supervise detached workers")
    except (AttributeError, OSError, ValueError):
        run["incomplete"] = True
        yield None
        return
    try:
        yield previous
    finally:
        if prctl(set_subreaper, old.value, 0, 0, 0):
            run["incomplete"] = True


def reap_workers(run, previous):
    if previous is None:
        return False
    # Popen owns the leader. Never wait for an unrelated, pre-existing child.
    adopted = direct_children() - previous - {run["leader"]}
    for pid in adopted:
        run["children"].setdefault(pid, None)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done and (code := os.waitstatus_to_exitcode(status)):
            run.setdefault("worker_failures", {})[pid] = code
    # A reaped worker may have children of its own. Require another empty poll.
    return bool(adopted)


def observe_children(run):
    """Track the leader's session, direct descendants and previously seen PID/start pairs."""
    live = False
    children = run["children"]
    previous = len(children)
    for proc in p.pids():
        try:
            fields = (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()
            pid, started = int(proc.name), int(fields[19])
            if fields[0] == b"Z":
                continue
            if (int(fields[3]) == run["leader"] or int(fields[1]) in children
                    or children.get(pid) == started):
                children[pid] = started
                live = True
        except (FileNotFoundError, ProcessLookupError):
            continue  # Process ended before open or between open and read.
        except (OSError, IndexError, ValueError):
            run["incomplete"] = True
    if previous != len(children) or run.get("leader_started") is None:
        run["leader_started"] = children[run["leader"]]
        save_receipt(run)
    return live


def queue_finished(run):
    with p.directory(Path(run["queue"])) as fd:
        entries = os.listdir(fd)
    failures = sum(name.endswith(FAILED_SUFFIX) for name in entries)
    if failures:
        run["queue_failed"] = True
    return failures == len(entries)


def wait_for_workers(run, child, wait, previous):
    deadline = None
    while True:
        try:
            rc = child.poll()
            # An enumeration started before exit can miss a last fork.
            live = observe_children(run)
            adopted = reap_workers(run, previous)
            if rc is not None:
                deadline = deadline or time.monotonic() + wait
                if not live and not adopted and queue_finished(run):
                    return rc
                if time.monotonic() >= deadline:
                    run["pending"] = True
                    return rc
        except OSError:
            run["incomplete"] = True
            return child.wait()
        time.sleep(0.1)


def supervise(run, child, wait, previous):
    def forward(sig, _frame):
        run.setdefault("interrupted", sig)
        # The group created by start_new_session can outlive the leader. Never
        # signal a new leader that has reused its PID after we reaped our child.
        if child.returncode is not None and (p.PROC / str(child.pid)).exists():
            return
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            return  # Last group member already exited. The interruption still counts.

    old = {s: signal.signal(s, forward) for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    try:
        run["leader"] = child.pid
        run["children"][child.pid] = None
        save_receipt(run)
        rc = wait_for_workers(run, child, wait, previous)
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)
    run["leader_exit_code"] = rc
    if run.get("interrupted") and rc == 0:
        return 128 + run["interrupted"]
    return 128 - rc if rc < 0 else rc


def run_status(run):
    if run.get("interrupted") or run["leader_exit_code"] < 0 or run["exit_code"] == 130:
        return "interrupted"
    if run["exit_code"] or run.get("worker_failures") or run.get("queue_failed"):
        return "failed"
    if run.get("pending") or run.get("incomplete"):
        return "pending"
    if run["cgroup_oom_kills"] is None:
        return "memory counters unavailable"
    if run["cgroup_oom_kills"]:
        return "memory event"
    return "passed"


def finish_outputs(target, run, cleanup):
    out = Path(run["outputs"])
    run["retained"] = "preserve evidence" if run["status"] != "passed" else "disposal not requested"
    try:
        rows, _ = inspect(target, [out], [], [], instant=out)
        item = rows[0]
        run.update(allocated_bytes=item["allocated_bytes"], output_fingerprint=item.get("fingerprint"),
                   lower_bound=item.get("lower_bound", False))
        save_receipt(run)
        if not cleanup or run["status"] != "passed" or run.get("incomplete"):
            return
        if item["action"] != "remove":
            run["retained"] = item["activity"] or item["reason"]
            return
        review = {"target": target, "items": rows, "finished": [], "created_ns": time.time_ns()}
        review["id"] = p.digest(review)
        result = apply(target, review, review["id"], instant=out)
        run["cleanup"] = result
        outcome = result["results"][0]
        run["retained"] = None if outcome["result"] == "removed" else outcome["reason"]
    except ERRORS:
        run["retained"] = "inspection failed, review output paths"


def test_program(command, cwd, repo):
    """Resolve one executable. No shell expansion, command strings or implicit interpreters."""
    program = command[0]
    if re.fullmatch(r"[\w][\w.+-]*", program, re.ASCII):
        resolved = shutil.which(program)
        if not resolved:
            raise FileNotFoundError
        path = Path(resolved)
    else:
        path = (Path(cwd) / program).resolve(strict=True)
        if not path.is_relative_to(repo) and path != Path(sys.executable).resolve():
            raise ValueError("Use a test program on PATH or an executable in this checkout")
    st = path.stat()
    if (not path.is_absolute() or not stat.S_ISREG(st.st_mode) or st.st_uid not in {0, os.getuid()}
            or st.st_mode & 0o022 or not os.access(path, os.X_OK)):
        raise ValueError("Untrusted test executable")
    return str(path)


def run(target, cwd, command, cleanup=False, wait=60, playwright=False, isolated_index=False):
    if not command or wait < 0:
        raise ValueError("Supply a test command and a nonnegative queue timeout")
    root = private_scratch(target)
    out = root / "outputs"
    env = run_environment(root, isolated_index)
    run = {"id": root.name, "owner": target["uid"], "worktree": target["repo"], "cwd": str(cwd),
           "git": target["git"], "outputs": str(out), "output_identity": p.stamp(out.stat())[:2],
           "queue": str(root / "queue"), "children": {}, "status": "running", "before": p.memory(),
           "started_ns": time.time_ns(), "receipt": str(root / RECEIPT)}
    save_receipt(run)
    with worker_scope(run) as previous:
        try:
            argv = [test_program(command, cwd, target["repo"]), *command[1:]]
            if playwright:
                argv.extend(["--output", str(out / "results")])
            with (out / "test.log").open("xb") as log:
                child = subprocess.Popen(argv, cwd=cwd, env=env, start_new_session=True,
                                         stdout=log, stderr=subprocess.STDOUT)
        except (OSError, ValueError):
            run.update(status="launch failed", exit_code=127, retained="check the test command")
            save_receipt(run)
            return run, 127
        code = supervise(run, child, wait, previous)
    run.update(exit_code=code, ended_ns=time.time_ns(), after=p.memory())
    a, b = run["before"]["oom_kill"], run["after"]["oom_kill"]
    same_group = run["before"].get("group") == run["after"].get("group")
    run["cgroup_oom_kills"] = b - a if same_group and a is not None and b is not None and b >= a else None
    run["status"] = run_status(run)
    save_receipt(run)
    finish_outputs(target, run, cleanup)
    save_receipt(run)
    return run, code


def arguments(argv):
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--repo", type=Path, default=Path.cwd())
    cli.add_argument("--verify-docker-via", metavar="MAC_SSH_ALIAS")
    subs = cli.add_subparsers(dest="op")
    inspect_cmd = subs.add_parser("plan", allow_abbrev=False, help="read-only, JSON on stdout")
    inspect_cmd.add_argument("--finished-run", type=p.absolute, action="append", default=[])
    inspect_cmd.add_argument("--archive", type=p.absolute, action="append", default=[])
    inspect_cmd.add_argument("paths", nargs="*", type=p.absolute)
    commit = subs.add_parser("apply", allow_abbrev=False)
    commit.add_argument("file", type=Path)
    commit.add_argument("--approve", required=True)
    commit.add_argument("--mac-host")
    commit.add_argument("--archive-to", type=p.absolute)
    launch = subs.add_parser("run", allow_abbrev=False)
    launch.add_argument("--cleanup-on-success", action="store_true")
    launch.add_argument("--playwright", action="store_true")
    launch.add_argument("--isolated-index", action="store_true")
    launch.add_argument("--wait", type=int, default=60)
    launch.add_argument("command", nargs=argparse.REMAINDER)
    return cli.parse_args(argv)


def launch_test(target, args):
    if args.command[:1] != ["--"]:
        raise ValueError("Separate the test command with --")
    # The public CLI accepts separate filenames, test labels and switches.
    # Put multi-step reproductions in a reviewed script in the checkout.
    command = []
    for arg in args.command[1:]:
        if not re.fullmatch(r"[\w@./:+,%=~#' \[\]?*()-]+", arg):
            raise ValueError("Use plain test arguments or a script in this checkout")
        command.append(arg)
    receipt, status = run(target, args.repo, command, args.cleanup_on_success, args.wait,
                          args.playwright, args.isolated_index)
    result = {k: receipt[k] for k in ("id", "owner", "worktree", "outputs", "receipt", "exit_code",
              "status", "cgroup_oom_kills", "allocated_bytes", "lower_bound", "incomplete", "retained",
              "worker_failures", "queue_failed")
              if k in receipt}
    result["child_count"] = len(receipt["children"])
    if "cleanup" in receipt:
        result.update({k: receipt["cleanup"][k] for k in ("removed_bytes", "after", "new_or_changed")})
    return result, status


def push_archives(target, args, review):
    from offload import host_identity, push
    copies = [row for row in review["items"] if row["action"] == "archive"]
    if not copies:
        return {}
    host = host_identity(args.mac_host, target["repo"], [args.archive_to])
    if any(host[k] != target[k] for k in DOCKER_IDENTITY) or target.get("docker", host) != host:
        raise ValueError("Archive host cannot confirm the GitNexus container")
    receipts = {}
    folders = []
    for row in copies:
        folder = push(args.mac_host, args.archive_to, row, recheck(target, review, row))
        print(json.dumps({"verified_archive": folder, "original": row["path"]}), file=sys.stderr)
        folders.append(folder)
        receipts[row["path"]] = row["fingerprint"]
    if host_identity(args.mac_host, target["repo"], folders) != host:
        raise ValueError("Archive host changed during transfer")
    return receipts


def apply_plan(target, args, review, receipts, stream):
    approved(target, review, args.approve)
    if args.mac_host or args.archive_to:
        if not (args.mac_host and args.archive_to) or ("docker" in target and not args.verify_docker_via):
            raise ValueError("Specify both a trusted Mac and its private destination from Linux")
        receipts = push_archives(target, args, review)
    if args.verify_docker_via and target != identify(args, None):
        raise ValueError("Container or volume users changed")
    if stream:
        from offload import send
        item = next(i for i in review["items"] if i["path"] == stream and i["action"] == "archive")
        send(stream, recheck(target, review, item), item["fingerprint"])
        return None
    return apply(target, review, args.approve, receipts=receipts)


def identify(args, docker):
    target = p.identity(args.repo)
    if args.verify_docker_via:
        if docker or args.op not in ("plan", "apply"):
            raise ValueError("Verify Docker mounts only from the container for a plan or apply")
        from offload import host_identity
        docker = host_identity(args.verify_docker_via, target["repo"])
    if docker:
        if any(target[k] != docker[k] for k in DOCKER_IDENTITY):
            raise ValueError("Container owner or worktree changed")
        target.update(docker=docker, volumes=docker["volumes"])
    return target


def main(argv=None, *, docker=None, reviewed=None, receipts=None, stream=None):
    args = arguments(argv)
    target = identify(args, docker)
    status = 0
    if args.op == "run":
        result, status = launch_test(target, args)
    elif args.op == "apply":
        review = reviewed if docker else p.read_plan(args.file)
        result = apply_plan(target, args, review, receipts, stream)
        if result is None:
            return 0
    else:
        result = plan(target, args.paths, args.finished_run, args.archive) if args.op else plan(target, [])
    print(json.dumps(result, indent=2, sort_keys=True))
    return status


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ERRORS:
        sys.exit("Check identity, inspection access, plan and any archive transfer. Review retained paths.")
