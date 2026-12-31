#!/usr/bin/env python3
"""GitNexus run inventory and exact-plan cleanup. Linux, Python 3.10+, stdlib."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import time

import probe as p

BASES = (Path("/tmp"), Path("/var/tmp"))
NPX = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".npm/_npx"
PROTECTED = {".git", ".gitnexus", ".codex", ".claude", ".agents", ".ssh", ".npmrc",
             ".gitmodules", ".worktrees", ".gn-queue", ".env", "AGENTS.override.md",
             ".cursor", ".history", ".context", ".claude-mem", ".config", ".local"}
READY = {"source.ready", "deps.ready", "backend.ready"}
COPY = re.compile(r"src|source|paired|test-copy(?:-[\w.-]+)?|runtime(?:-[\w.-]+)?")
PAYLOAD = re.compile(r"(?:[0-9]+-)?[0-9a-f]{8,128}(?:\.json|\.bin)?|[0-9]+-expiry")
CACHE_DIR = re.compile(r"v[0-9][\w.-]*|[0-9a-f]{2}|index-v[0-9]+|content-v[0-9]+|sha[0-9]+|tmp")
PENDING = {".queued", "queued", ".pending", "pending", ".running", "running", ".retry",
           "queue.pending", "retry.pending", "failed", ".failed", "oom", "interrupted"}
ERRORS = (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.SubprocessError)


def within(x, y):
    return x == y or y in x.parents


def legacy_root(root, repo):
    if root.parent in BASES:
        return bool(re.fullmatch(r"gitnexus-[\w.' -]+", root.name))
    area = repo / ".worktrees"
    if root != area and within(root, area):
        parts = root.relative_to(area).parts
        return len(parts) >= 2 and bool(re.fullmatch(r"(?:deliver|cpp-[0-9]+)-evidence", parts[0]))
    return False


def scope(path, finished, repo):
    for root in [path, *path.parents]:
        if root.parent == NPX:
            return root, "npx"
        if root.parent in BASES and root.name.startswith("gitnexus-test-"):
            with p.directory(root) as fd:
                if "run.json" in os.listdir(fd):
                    return root, "run"
        if root in finished and legacy_root(root, repo):
            return root, "legacy"
    return path, "unknown"


def boundary(path, root, kind, target, table):
    repo = Path(target["repo"])
    base = repo if within(path, repo) else (NPX.parent if kind == "npx" else Path("/"))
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


def gate(path, root, kind, target, archive):
    """Check provenance independently of the plan's requested action."""
    repo = Path(target["repo"])
    if any(within(Path(w), path) or (w != str(repo) and within(path, Path(w)))
           for w in target["worktrees"]):
        return "keep", "registered worktree"
    if kind == "unknown":
        return "keep", "no verified GitNexus run or package receipt"
    if (set(path.parts) & (PROTECTED - {".worktrees"}) or "node_modules" in path.parts
            or (kind != "npx" and set(path.parts) & {".npm", ".cache", ".venv", ".bun"})):
        return "keep", "protected state or dependencies"
    if within(path, repo) and (not within(path, repo / ".worktrees") or
                              p.git(repo, "--literal-pathspecs", "ls-files", "-z", "--", path)):
        return "keep", "checkout or tracked files"
    with p.directory(root) as fd:
        s = os.fstat(fd)
        if s.st_uid != os.getuid() or s.st_mode & (0o077 if kind == "run" else 0o022):
            return "keep", "untrusted run directory owner or mode"
        names = set(os.listdir(fd))
    if kind == "npx":
        package = p.metadata(root / "package.json")
        if (path != root or not re.fullmatch("[0-9a-f]{16}", root.name)
                or names - {"node_modules", "package-lock.json", "package.json"}
                or list(package.get("dependencies", {})) != ["gitnexus"]
                or any(package.get(key) for key in ("devDependencies", "optionalDependencies", "workspaces"))
                or p.metadata(root / "node_modules/gitnexus/package.json").get("name") != "gitnexus"):
            return "keep", "shared or unrelated npm package"
        return "remove", "dedicated GitNexus npx install"
    if kind == "run":
        run = p.metadata(root / "run.json")
        if (run.get("worktree") != str(repo) or run.get("owner") != target["uid"]
                or run.get("id") != root.name or run.get("git") != target["git"]
                or run.get("status") != "passed" or run.get("exit_code") != 0 or run.get("incomplete")):
            return "keep", "run incomplete, failed, interrupted, or unverified"
        if path != root / "outputs" or run["output_identity"] != list(p.stamp(path.lstat())[:2]):
            return "keep", "outside recorded output or replaced"
        with p.directory(root / "queue") as queue:
            if os.listdir(queue):
                return "keep", "queued steps"
        return "remove", "recorded successful test output"
    if root == path:
        return "keep", "run root is not disposable"
    boundary = repo / ".worktrees" if within(root, repo) else root.parent
    for parent in path.parents:
        if parent == boundary:
            break
        with p.directory(parent) as fd:
            names = set(os.listdir(fd))
        if names & (READY | PENDING | {".git", "SKILL.md", "run.json"}) or any(
                n.endswith((".pending", ".queued")) for n in names):
            return "keep", "setup, retry or queued work must stay together"
        for name in names:
            if name.endswith((".exit", ".exitcode", "exit-code", "exit_code")) and p.small(parent / name, 24).strip() != b"0":
                return "keep", "unsuccessful step or unknown retry state"
    if path in archive and COPY.fullmatch(path.name):
        return "archive", "finished test copy, verified Mac archive required"
    if cache_name(path, target["uid"]):
        return "remove", "known cache in verified finished run"
    return "keep", "outside the disposable allowlist"


def blocked(entries, kind, cache, path, repo):
    for rel in entries:
        name = Path(rel).name
        if (name in PROTECTED | PENDING | READY or name.startswith(".env.")
                or name.endswith((".queued", ".pending", ".pem", ".key"))):
            return "protected metadata, queued work or retry markers"
        if name == "SKILL.md":
            if (kind != "npx" or not rel.startswith("node_modules/gitnexus/skills/")
                    or p.small(path / rel, 524288) != p.small(repo / Path(rel).relative_to("node_modules"), 524288)):
                return "skill draft or modified package skill"
        if kind != "npx" and name in {"node_modules", "handoff", ".npm"}:
            return "skill, handoff, dependency or shared cache"
        if kind == "legacy" and (name in {"lbug", "gitnexus.json", "registry.json", "run.json"}
                or name.endswith((".log", ".trace", ".har", ".webm", ".zip", ".png", ".exit", ".exitcode"))):
            return "possible failure evidence"
        if cache and rel != "." and not (
                CACHE_DIR if stat.S_ISDIR(entries[rel][4]) else PAYLOAD).fullmatch(name):
            return "unrecognized cache content"
    return None


def discover(target):
    repo = Path(target["repo"])
    roots = {Path(w) for w in target["worktrees"] if w != str(repo)}
    for base in (repo / ".worktrees", *BASES, NPX):
        try:
            with p.directory(base) as fd:
                for name in os.listdir(fd):
                    path = base / name
                    if base in BASES and not name.startswith("gitnexus-"):
                        continue
                    if base == NPX:
                        try:
                            if "gitnexus" not in p.metadata(path / "package.json").get("dependencies", {}):
                                continue
                        except ERRORS:
                            continue
                    if name.startswith("gitnexus-test-") and base in BASES:
                        try:
                            if p.metadata(path / "run.json").get("id") == name:
                                with p.directory(path) as run:
                                    if set(os.listdir(run)) == {"queue", "run.json"}:
                                        continue
                                with p.directory(path / "outputs"):
                                    roots.add(path / "outputs")
                                    continue
                        except ERRORS:
                            pass
                    roots.add(path)
        except FileNotFoundError:
            pass
    return sorted(roots)


def inspect(target, paths, finished, archives, *, instant=None):
    table = p.mounts()
    repo = Path(target["repo"])
    scopes = {}
    for path in paths:
        try:
            scopes[path] = scope(path, finished, repo)
        except ERRORS:
            scopes[path] = path, "unknown"
    busy, locks, complete = p.activity({r for r, _ in scopes.values()})
    remaining, seen, rows = p.LIMIT, set(), []
    single = {}
    ordered = sorted(scopes, key=lambda x: (len(x.parts), str(x)))
    for index, path in enumerate(ordered):
        root, kind = scopes[path]
        active = sorted(busy[str(root)])
        row = dict(path=str(path), owner=None, newest_ns=None, allocated_bytes=None,
                   activity=active, action="keep", inspected=complete, reason="inspection incomplete")
        rows.append(row)
        try:
            if path == Path("/") or (kind == "unknown" and not
                    (within(path, repo / ".worktrees") or str(path) in target["worktrees"]
                     or any(path.is_relative_to(b) and path.relative_to(b).parts
                            and path.relative_to(b).parts[0].startswith("gitnexus-") for b in BASES))):
                row["reason"] = "outside verified scope"
                continue
            with p.directory(path.parent) as fd:
                top = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            row.update(owner=top.st_uid, newest_ns=max(top.st_mtime_ns, top.st_ctime_ns))
            if not stat.S_ISDIR(top.st_mode) or path in table:
                row["reason"] = "mount, symlink or non-directory"
                continue
            if boundary(path, root, kind, target, table):
                row["reason"] = "mount or Docker volume"
                continue
            if any(within(path, Path(prev["path"])) for prev in rows[:-1]):
                row["reason"] = "overlap with an inventoried parent"
                continue
            action, reason = gate(path, root, kind, target, archives)
            quota = remaining // (len(ordered) - index)
            budget = [quota]
            entries, issues = p.scan(path, table, budget, npx=kind == "npx")
            remaining -= quota - budget[0]
            if not entries:
                row.update(inspected=False, reason="inspection budget reached")
                continue
            newest, latest = max(entries.items(), key=lambda x: max(x[1][7:9]))
            sizes = {s[:2]: s[-1] for s in entries.values()}
            mount = p.mount_for(path, table)
            row.update(entries=len(entries), allocated_bytes=sum(sizes.values()), counted_bytes=sum(v for k, v in sizes.items() if k not in seen),
                       newest_ns=max(latest[7:9]), newest_path=str(path / newest),
                       fingerprint=p.digest([entries, table[mount], p.stamp(root.lstat())[:3]]))
            if issues & {"inspection budget reached", "mount boundary"}:
                row.update(inspected=False, lower_bound=True)
            seen.update(sizes)
            if len(paths) == 1:
                single = entries
            if locks & sizes.keys():
                active.append("file lock or waiter")
            if not complete:
                active.append("process inspection incomplete")
            age = time.time_ns() - row["newest_ns"]
            if action == "keep":
                pass
            elif not complete:
                reason = "process inspection incomplete"
            elif active:
                reason = "process activity or file lock"
            elif issues:
                reason = ", ".join(sorted(issues))
            elif protected := blocked(entries, kind, kind == "legacy" and action == "remove", path, repo):
                reason = protected
            elif kind == "run" and path != instant and (
                    p.metadata(root / "run.json").get("output_fingerprint") != row["fingerprint"]):
                reason = "changed since the run ended"
            elif path != instant and age < (604800 if kind == "npx" else 3600) * 10**9:
                reason = "recent nested change"
            else:
                row["action"] = action
            row["reason"] = reason
        except FileNotFoundError:
            row.update(inspected=False, reason="missing path or proof")
        except ERRORS:
            row.update(inspected=False, reason="inspection incomplete or unsafe path")
    return rows, single


def plan(target, paths, finished=(), archives=()):
    if finished and not (paths or archives):
        raise ValueError("Name specific candidates for the finished job")
    paths = sorted(set(paths) | set(archives)) or discover(target)
    rows, _ = inspect(target, paths, finished, archives)
    result = dict(target=target, created_ns=time.time_ns(), finished=sorted(map(str, finished)),
                  items=rows, disks=p.disks([target["repo"], *paths], p.mounts()), memory=p.memory(),
                  counted_bytes=sum(x.get("counted_bytes", 0) for x in rows))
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
        raise RecheckFailed("process inspection incomplete")
    if busy[str(root)] or any(s[:2] in locks for s in entries.values()):
        raise RecheckFailed("new process activity or file lock")
    if boundary(path, root, kind, target, p.mounts()):
        raise RecheckFailed("mount or Docker volume changed")
    action, reason = gate(path, root, kind, target, archives)
    if action != item["action"]:
        raise RecheckFailed(reason)
    return entries


def remove_exact(path, entries, removed):
    """Only unlink reviewed names relative to the validated directory descriptors."""
    mounts = p.mounts()
    if any(within(m, path) for m in mounts):
        raise ValueError("Mount appeared")
    unlinked = Counter()

    def drop(parent, name, rel):
        expected = entries[str(rel)]
        st = os.stat(name, dir_fd=parent, follow_symlinks=False)
        stamp = p.stamp(st)
        key = stamp[:2]
        if stamp != expected and not (unlinked[key] and stamp[:5] == expected[:5]
                and stamp[5] + unlinked[key] == expected[5] and stamp[6:8] == expected[6:8]):
            raise ValueError("Changed node")
        if stat.S_ISDIR(st.st_mode):
            fd = os.open(name, p.DIR, dir_fd=parent)
            try:
                if p.stamp(os.fstat(fd)) != expected:
                    raise ValueError("Directory changed")
                children = os.listdir(fd)
                if any(str(rel / n) not in entries for n in children):
                    raise ValueError("New child")
                for n in children:
                    drop(fd, n, rel / n)
                if p.stamp(os.stat(name, dir_fd=parent, follow_symlinks=False))[:2] != key:
                    raise ValueError("Directory replaced")
                os.rmdir(name, dir_fd=parent)
            finally:
                os.close(fd)
        else:
            os.unlink(name, dir_fd=parent)
            unlinked[key] += 1
            if st.st_nlink > 1:
                return
        removed[0] += expected[-1]

    with p.directory(path.parent) as parent:
        drop(parent, path.name, Path("."))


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


def apply(target, plan, approval, *, receipts=None, instant=None):
    approved(target, plan, approval)
    paths = [p.absolute(i["path"]) for i in plan["items"]]
    finished = list(map(p.absolute, plan["finished"]))
    siblings = neighbours(target, paths, finished)
    before = p.disks([target["repo"], *paths], p.mounts())
    result, removed, done = [], [0], set()
    for item in plan["items"]:
        path = p.absolute(item["path"])
        if item["action"] == "keep":
            continue
        start = removed[0]
        row = dict(path=str(path), result="skipped", reason="missing, changed, busy or unsafe")
        result.append(row)
        try:
            if item["action"] == "archive":
                if (receipts or {}).get(str(path)) != item["fingerprint"]:
                    row["reason"] = "verified Mac archive missing"
                    continue
            entries = recheck(target, plan, item, instant)
            remove_exact(path, entries, removed)
            done.add(str(path))
            row.update(result="removed", reason=item["reason"])
        except RecheckFailed as exc:
            row["reason"] = str(exc)
        except ERRORS:
            if removed[0] != start:
                row.update(result="partial", reason="stopped during removal, inspect remaining files")
        finally:
            row["removed_bytes"] = removed[0] - start
    after = p.disks([target["repo"], *paths], p.mounts())
    for disk in after:
        old = next((d for d in before if d["device"] == disk["device"]), None)
        disk["net_free_gain"] = disk["free"] - old["free"] if old else None
    fresh, left = [], []
    added = neighbours(target, paths, finished) - siblings
    current, _ = inspect(target, [*paths, *added], finished, [])
    prior = {i["path"]: i for i in plan["items"]}
    for row in current:
        if row["allocated_bytes"] is None:
            continue
        if row["path"] in done or row["fingerprint"] != prior.get(row["path"], {}).get("fingerprint"):
            fresh.append(dict(path=row["path"], allocated_bytes=row["allocated_bytes"]))
            row.update(action="keep", reason="new or changed output needs a new review")
        elif row["action"] != "keep":
            row.update(action="keep", reason="check skipped item and obtain a fresh plan")
        left.append(row)
    return dict(results=result, removed_bytes=removed[0], before=before, after=after,
                new_or_changed=fresh, memory=p.memory(),
                remaining=sorted(left, key=lambda r: -r["allocated_bytes"])[:5])


def run(target, cwd, command, cleanup=False, wait=60, playwright=False, isolated_index=False):
    import signal
    import tempfile

    if not command or wait < 0:
        raise ValueError("Supply a test command and a nonnegative queue timeout")
    root = Path(tempfile.mkdtemp(prefix="gitnexus-test-", dir=BASES[0]))
    out, queue = root / "outputs", root / "queue"
    queue.mkdir()
    out.mkdir()
    for label in ("tmp", "results", "report", "inputs", "traces", "screenshots"):
        (out / label).mkdir()
    tmp = str(out / "tmp")
    env = dict(os.environ, TMPDIR=tmp, TMP=tmp, TEMP=tmp, GITNEXUS_TEST_OUTPUT=str(out),
               NODE_COMPILE_CACHE=str(out / "node-compile-cache"), GITNEXUS_TEST_QUEUE=str(queue),
               PLAYWRIGHT_HTML_OUTPUT_DIR=str(out / "report"), PLAYWRIGHT_HTML_OPEN="never")
    if isolated_index:
        (out / "identity").mkdir(mode=0o700)
        for key in ("GITNEXUS_STORAGE_ROOT", "GITNEXUS_EMBEDDING_RUNTIME_DIR"):
            env.pop(key, None)
        env.update(GITNEXUS_HOME=str(out / "home"), GITNEXUS_STORAGE_PATH=str(out / "index"),
                   GITNEXUS_SHARED_STORE="off", GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR=str(out / "identity"))
    if playwright:
        command = [*command, "--output", str(out / "results")]
    run = dict(id=root.name, owner=target["uid"], worktree=target["repo"], cwd=str(cwd),
               git=target["git"], outputs=str(out), output_identity=p.stamp(out.stat())[:2],
               queue=str(queue), children={}, status="running", before=p.memory(),
               started_ns=time.time_ns(), receipt=str(root / "run.json"))

    def save():
        try:
            with p.directory(root) as fd:
                file = os.open("next.json", os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600, dir_fd=fd)
                with os.fdopen(file, "w") as f:
                    json.dump(run, f)
                os.replace("next.json", "run.json", src_dir_fd=fd, dst_dir_fd=fd)
        except OSError:
            if "leader" not in run and "exit_code" not in run:
                raise
            run["incomplete"] = True

    save()
    try:
        with (out / "test.log").open("xb") as log:
            child = subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                                     stdout=log, stderr=subprocess.STDOUT)
    except OSError:
        run.update(status="launch failed", exit_code=127)
        save()
        return run, 127

    def forward(sig, _frame):
        run["interrupted"] = sig
        if child.poll() is None:
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                pass

    old = {s: signal.signal(s, forward) for s in (signal.SIGINT, signal.SIGTERM)}
    run["leader"] = child.pid
    run["children"][child.pid] = None
    save()
    deadline = None
    try:
        while True:
            live = False
            previous = len(run["children"])
            try:
                processes = p.pids()
            except OSError:
                run["incomplete"] = True
                processes = ()
            for proc in processes:
                try:
                    fields = (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()
                    pid = int(proc.name)
                    if fields[0] != b"Z" and (int(fields[3]) == child.pid or
                            int(fields[1]) in run["children"] or run["children"].get(pid) == int(fields[19])):
                        run["children"][pid] = int(fields[19])
                        live = True
                except FileNotFoundError:
                    continue
                except (OSError, IndexError, ValueError):
                    run["incomplete"] = True
            if previous != len(run["children"]) or run.get("leader_started") is None:
                run["leader_started"] = run["children"][child.pid]
                save()
            rc = child.poll()
            if rc is not None:
                deadline = deadline or time.monotonic() + wait
                try:
                    with p.directory(queue) as fd:
                        if not live and not os.listdir(fd):
                            break
                except OSError:
                    run["incomplete"] = True
                    break
                if time.monotonic() >= deadline:
                    run["pending"] = True
                    break
            time.sleep(0.1)
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)

    code = 128 - rc if rc < 0 else rc
    run.update(exit_code=code, ended_ns=time.time_ns(), after=p.memory())
    a, b = run["before"]["oom_kill"], run["after"]["oom_kill"]
    run["cgroup_oom_kills"] = None if a is None or b is None else b - a
    run["status"] = ("interrupted" if run.get("interrupted") or rc < 0 or code == 130 else
                     "failed" if code else "pending" if run.get("pending") or run.get("incomplete") else
                     "memory event" if run["cgroup_oom_kills"] else "passed")
    save()
    run["retained"] = "preserve evidence" if run["status"] != "passed" else "disposal not requested"
    try:
        rows, _ = inspect(target, [out], [], [], instant=out)
        item = rows[0]
        run.update(allocated_bytes=item["allocated_bytes"], output_fingerprint=item.get("fingerprint"),
                   lower_bound=item.get("lower_bound", False))
        save()
        if cleanup and run["status"] == "passed" and not run.get("incomplete"):
            if item["action"] == "remove":
                review = dict(target=target, items=rows, finished=[], created_ns=time.time_ns())
                review["id"] = p.digest(review)
                result = apply(target, review, review["id"], instant=out)
                run["cleanup"] = result
                outcome = result["results"][0]
                run["retained"] = None if outcome["result"] == "removed" else outcome["reason"]
            else:
                run["retained"] = item["activity"] or item["reason"]
    except ERRORS:
        run["retained"] = "inspection failed, review output paths"
    save()
    return run, code


def main(argv=None, *, docker=None, reviewed=None, receipts=None, stream=None):
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--repo", type=Path, default=Path.cwd())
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
    args = cli.parse_args(argv)
    target = p.identity(args.repo)
    if docker:
        if any(target[k] != docker[k] for k in ("repo", "uid", "user")):
            raise ValueError("Container owner or worktree changed")
        target.update(docker=docker, volumes=docker["volumes"])
    status = 0
    if args.op == "run":
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        receipt, status = run(target, args.repo, command, args.cleanup_on_success, args.wait,
                              args.playwright, args.isolated_index)
        result = {k: receipt[k] for k in ("id", "owner", "worktree", "outputs", "receipt", "exit_code",
                  "status", "cgroup_oom_kills", "allocated_bytes", "lower_bound", "incomplete", "retained")
                  if k in receipt}
        result["child_count"] = len(receipt["children"])
        if "cleanup" in receipt:
            result.update({k: receipt["cleanup"][k] for k in ("removed_bytes", "after", "new_or_changed")})
    elif args.op == "apply":
        review = reviewed if docker else json.loads(args.file.read_bytes())
        approved(target, review, args.approve)
        if args.mac_host or args.archive_to:
            if docker or not (args.mac_host and args.archive_to):
                raise ValueError("Specify both a trusted Mac and its private destination from Linux")
            from offload import push
            receipts = {}
            for row in review["items"]:
                if row["action"] == "archive":
                    folder = push(args.mac_host, args.archive_to, row, recheck(target, review, row))
                    print(json.dumps({"verified_archive": folder, "original": row["path"]}), file=sys.stderr)
                    receipts[row["path"]] = row["fingerprint"]
        if stream:
            from offload import send
            item = next(i for i in review["items"] if i["path"] == stream and i["action"] == "archive")
            send(stream, recheck(target, review, item), item["fingerprint"])
            return 0
        result = apply(target, review, args.approve, receipts=receipts)
    else:
        result = plan(target, args.paths, args.finished_run, args.archive) if args.op else plan(target, [])
    print(json.dumps(result, indent=2, sort_keys=True))
    return status


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ERRORS:
        sys.exit("Check identity, inspection access, plan and any archive transfer. Review retained paths.")
