"""Only synthetic repos and disposable directories. Never use the caller's checkout."""
import contextlib
import io
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cleanup as c
import offload as mac
import probe as p

SYSTEM_PIDS = p.pids
SYSTEM_MEMORY = p.memory


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="gn-cleanup-fixture-")
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.repo = self.base / "GitNexus"
        self.root = self.base / "gitnexus-delivery-4850.fixture"
        self.root.mkdir(mode=0o700)
        (self.repo / "gitnexus").mkdir(parents=True)
        for path, name in [(self.repo, "gitnexus-monorepo"), (self.repo / "gitnexus", "gitnexus")]:
            (path / "package.json").write_text(json.dumps({"name": name}))
        self.enter(patch.dict(os.environ, HOME=str(self.base), XDG_CONFIG_HOME=str(self.base / ".config"),
                              GIT_CONFIG_NOSYSTEM="1"))
        self.enter(patch.object(c, "BASES", (self.base,)))
        self.enter(patch.object(c, "NPX", self.base / ".npm/_npx"))
        self.visible = []
        self.enter(patch.object(p, "pids", return_value=self.visible))
        self.enter(patch.object(p, "memory", return_value={"oom_kill": 0, "group": [1, 1]}))
        self.git("init", "-q")
        self.git("add", "package.json", "gitnexus/package.json")
        self.git("-c", "user.email=tests@invalid", "-c", "user.name=fixture", "commit", "-qm", "base")
        self.target = p.identity(self.repo)
        self.cache = self.make("node-compile-cache")
        self.now = time.time_ns() + 8 * 86400 * 10**9
        self.enter(patch.object(time, "time_ns", return_value=self.now))

    def enter(self, cm):
        cm.start()
        self.addCleanup(cm.stop)

    def git(self, *args):
        return p.git(self.repo, "-c", "core.hooksPath=/dev/null", *args)

    def test_fixture_git_preserves_only_system_config_isolation(self):
        with patch.dict(os.environ, GIT_DIR="unrelated", GIT_CONFIG_NOSYSTEM="1"), \
                patch.object(subprocess, "check_output", return_value=b"") as execute:
            self.git("status")
        env = execute.call_args.kwargs["env"]
        self.assertEqual(env.get("GIT_CONFIG_NOSYSTEM"), "1")
        self.assertNotIn("GIT_DIR", env)

    def make(self, name):
        d = self.root / name
        d.mkdir(parents=True)
        label = "data"
        if c.cache_name(d, os.getuid()):
            label = "101-" + "a" * 40 if d.name.startswith("tsx") else "01b65814"
        (d / label).write_bytes(b"x" * 10000)
        return d

    def plan(self, *paths, archive=()):
        return c.plan(self.target, paths, [self.root], archive)

    def apply(self, review, **kw):
        return c.apply(self.target, review, review["id"], **kw)

    def test_dry_run_overlap_hard_links_and_repeat(self):
        other = self.make("worker's copy/only-installed-cache/_cacache")
        os.link(other / "01b65814", other / "04821a32")
        before = p.scan(other, p.mounts(), [100])[0]
        review = self.plan(other, self.cache, other / "missing")
        self.assertEqual(before, p.scan(other, p.mounts(), [100])[0])
        self.assertEqual([r["action"] for r in review["items"]].count("remove"), 2)
        expected = sum(x.stat().st_blocks * 512 for x in (other, other / "01b65814", self.cache,
                                                         self.cache / "01b65814"))
        self.assertEqual(review["counted_bytes"], expected)
        self.assertEqual(self.apply(review)["removed_bytes"], expected)
        self.assertFalse(other.exists() or self.cache.exists())
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.cache.mkdir()
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertTrue(self.cache.exists())

    def test_partial_unlink_even_if_no_blocks_reclaimed(self):
        unlink = os.unlink
        calls = []
        def stop_second(name, **kwargs):
            if calls:
                raise OSError("busy")
            unlink(name, **kwargs)
            calls.append(name)
        for kind in ("empty", "hardlink"):
            calls.clear()
            cache = self.make(kind + "/node-compile-cache")
            other = cache / "aaaaabbb"
            if kind == "empty":
                (cache / "01b65814").write_bytes(b"")
                other.touch()
            else:
                os.link(cache / "01b65814", other)
            review = self.plan(cache)
            with patch.object(os, "unlink", stop_second):
                result = self.apply(review)["results"][0]
            self.assertEqual(result["result"], "partial")
            self.assertEqual(result["removed_names"], 1)
            self.assertEqual(result["removed_bytes"], 0)
            self.assertEqual(len(list(cache.iterdir())), 1)

    def test_no_provenance_bad_approval_recent_and_edited_plan(self):
        self.assertEqual(c.plan(self.target, [self.cache])["items"][0]["action"], "keep")
        review = self.plan(self.cache)
        with self.assertRaises(ValueError):
            c.apply(self.target, review, "old id")
        review["items"][0]["path"] = str(self.repo)
        with self.assertRaises(ValueError):
            self.apply(review)
        time.time_ns.return_value = int(time.time() * 1e9)
        self.assertIn("recent", self.plan(self.cache)["items"][0]["reason"])
        self.assertTrue(self.cache.exists())

    def test_separate_nested_age_decisions(self):
        eligible = [self.make(f"{i}/tsx-cache-{os.getuid()}") for i in range(14)]
        fresh = [self.make(f"fresh{i}/node-compile-cache") for i in range(4)]
        for d in fresh:
            os.utime(d / "01b65814", ns=(self.now, self.now))
        review = self.plan(*eligible, *fresh)
        self.assertEqual(len(self.apply(review)["results"]), 14)
        self.assertTrue(all(x.exists() for x in fresh))
        self.assertFalse(any(x.exists() for x in eligible))

    def test_registered_worktrees_and_uncommitted_edits(self):
        src = self.root / "src"
        other = self.repo / ".worktrees/ship-6e31a07db-copy"
        siblings = [other.with_name(f"ship-6e31a07db-{i}") for i in range(6)]
        siblings.extend(other.with_name(f"deliver-{i}") for i in range(9))
        for d in (src, other, *siblings):
            self.git("worktree", "add", "--detach", "-q", str(d))
        (src / "package.json").write_text("staged")
        p.git(src, "add", "package.json")
        (src / "package.json").write_text("unstaged")
        (src / "untracked").touch()
        before = p.git(src, "status", "--porcelain", "-z")
        self.target = p.identity(self.repo)
        self.assertEqual(len(self.target["worktrees"]), 18)
        self.assertIn(str(src), self.target["worktrees"])
        self.assertIn(str(other), self.target["worktrees"])
        review = self.plan(src, other, archive=[src])
        self.assertTrue(all(r["action"] == "keep" for r in review["items"]))
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertEqual(before, p.git(src, "status", "--porcelain", "-z"))
        self.assertTrue((other / ".git").exists())

    def test_root_and_child_overlap_and_external_link(self):
        root = self.repo / ".worktrees/deliver-evidence"
        cache = self.make(root / "ship-6e31a07db/4172/node-compile-cache")
        review = self.plan(root, cache)
        self.assertEqual(review["counted_bytes"], review["items"][0]["allocated_bytes"])
        self.assertIn("overlap", review["items"][1]["reason"])
        os.link(cache / "01b65814", self.cache / "external-link")
        self.assertIn("external hard link", self.plan(self.cache)["items"][0]["reason"])

    def test_symlinks_to_shared_dependencies_and_sibling_git(self):
        main = self.repo / ".worktrees/deliver-4850/gitnexus/node_modules"
        main.mkdir(parents=True)
        (main / "valuable").touch()
        for name in ["gitnexus-test-fixture", "runtime-b"]:
            d = self.make(name + "/gitnexus")
            (d / "node_modules").symlink_to(main, target_is_directory=True)
            (d / ".git").mkdir()
            self.assertEqual(self.apply(self.plan(d, d / "node_modules"))["removed_bytes"], 0)
            self.assertTrue((d / ".git").is_dir())
        (self.cache / "deadbeef").symlink_to(main)
        review = self.plan(self.cache)
        self.assertIn("symlink", review["items"][0]["reason"])
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertTrue((main / "valuable").exists())

    def test_post_plan_replacements_new_files_and_mount(self):
        for change in ("edit", "new", "mount", "swap", "ancestor"):
            cache = self.make(change + "/node-compile-cache")
            review = self.plan(cache)
            if change == "edit":
                (cache / "01b65814").write_text("new")
            if change == "new":
                (cache / "unexpected").touch()
            if change == "swap":
                cache.rename(cache.with_name("moved"))
                cache.symlink_to(self.cache)
            if change == "ancestor":
                parent = cache.parent
                parent.rename(parent.with_name("original"))
                parent.symlink_to(parent.with_name("original"))
            table = p.mounts()
            if change == "mount":
                table[cache] = ("new", "ext4", "/")
            with patch.object(p, "mounts", return_value=table):
                self.assertEqual(self.apply(review)["removed_bytes"], 0, change)
            self.assertTrue((cache / "01b65814").exists())

    def test_live_cwd_open_log_mapping_lock_and_waiter(self):
        review = self.plan(self.cache)
        worker = """import fcntl, mmap, sys
f=open("01b65814","r+b")
m=mmap.mmap(f.fileno(),0)
fcntl.flock(f,fcntl.LOCK_EX)
print("ready",flush=True)
sys.stdin.read()
"""
        with subprocess.Popen([sys.executable, "-c", worker], cwd=self.cache,
                              stdout=subprocess.PIPE, stdin=subprocess.PIPE) as child:
            self.visible.append(Path("/proc") / str(child.pid))
            try:
                self.assertEqual(child.stdout.readline(), b"ready\n")
                active = " ".join(self.plan(self.cache)["items"][0]["activity"])
                for field in ("cwd", "open", "map", "lock"):
                    self.assertIn(field, active)
                self.assertEqual(self.apply(review)["removed_bytes"], 0)
            finally:
                child.stdin.close()
        self.assertTrue(self.cache.exists())

    def test_queued_or_incomplete_and_retry_units(self):
        for marker in ("source.ready", "backend.ready", "deps.ready", "queue.pending"):
            file = self.root / marker
            file.touch()
            self.assertEqual(self.apply(self.plan(self.cache))["removed_bytes"], 0)
            file.unlink()
        with patch.object(p, "activity", return_value=({str(self.root): set()}, set(), False)):
            self.assertEqual(self.apply(self.plan(self.cache))["removed_bytes"], 0)
        self.assertTrue(self.cache.exists())

    def test_npx_dedicated_and_unrelated(self):
        paths = []
        for i, name in enumerate(("gitnexus", "gitnexus", "other")):
            d = c.NPX / (str(i) * 16)
            pkg = d / "node_modules" / name
            pkg.mkdir(parents=True)
            (pkg / "package.json").write_text(json.dumps({"name": name, "version": "1.6.12"}))
            (d / "package.json").write_text(json.dumps({"dependencies": {name: "^1.6.12"}}))
            (d / "node_modules/.bin").mkdir()
            (d / "node_modules/.bin" / name).symlink_to("../" + name + "/cli.js")
            paths.append(d)
        shared = c.NPX.parent / "_cacache"
        shared.mkdir()
        worker = [sys.executable, "-c", "import sys;print('ready',flush=True);sys.stdin.read()"]
        with subprocess.Popen(worker, cwd=paths[-1], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            self.visible.append(Path("/proc") / str(child.pid))
            try:
                self.assertEqual(child.stdout.readline(), b"ready\n")
                review = self.plan(*paths, shared)
                self.assertEqual(sum(r["action"] == "remove" for r in review["items"]), 2)
                result = self.apply(review)
            finally:
                child.stdin.close()
        self.assertGreater(result["removed_bytes"], 0)
        self.assertFalse(paths[0].exists() or paths[1].exists())
        self.assertTrue(paths[-1].exists() and shared.exists())

    def test_archive_then_restore_and_change_after_verification(self):
        src = self.make("old copy's/runtime-latest")
        review = self.plan(src, archive=[src])
        row = review["items"][0]
        def send(f):
            mac.send(str(src), c.recheck(self.target, review, row), row["fingerprint"], f)
        with patch.object(sys, "platform", "darwin"):
            folder = mac.archive(self.base, row, send)
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual(json.loads((folder / "manifest.json").read_text())["original"], str(src))
        receipts = {str(src): row["fingerprint"]}
        self.assertGreater(self.apply(review, receipts=receipts)["removed_bytes"], 0)
        self.assertFalse(src.exists())
        restored = self.base / "restored copy"
        mac.restore(folder, restored)
        self.assertEqual((restored / "data").read_bytes(), b"x" * 10000)
        with self.assertRaises(FileExistsError):
            mac.restore(folder, restored)
        src.mkdir()
        (src / "new").touch()
        self.assertEqual(self.apply(review, receipts=receipts)["removed_bytes"], 0)
        self.assertTrue((src / "new").exists())

    def recover_copy(self, src):
        row = self.plan(src, archive=[src])["items"][0]
        self.assertEqual(row["action"], "archive")
        entries = p.scan(src, p.mounts(), [100])[0]
        def send(out):
            mac.send(str(src), entries, row["fingerprint"], out)
        with patch.object(sys, "platform", "darwin"):
            folder = mac.archive(self.base, row, send)
        dest = self.base / "recovered"
        mac.restore(folder, dest)
        return dest

    def test_archive_keeps_hard_linked_copies(self):
        src = self.make("src")
        os.link(src / "data", src / "shared")
        review = self.plan(src, archive=[src])
        self.assertEqual(review["items"][0]["action"], "keep")
        self.assertIn("hard link", review["items"][0]["reason"])
        self.assertFalse(self.apply(review)["results"])
        self.assertTrue((src / "data").samefile(src / "shared"))

    def test_recovery_keeps_owner_write_restrictions(self):
        src = self.make("src")
        (src / "data").chmod(0o444)
        script = src / "runner"
        script.touch()
        script.chmod(0o555)
        dest = self.recover_copy(src)
        self.assertEqual(stat.S_IMODE((dest / "data").stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE((dest / "runner").stat().st_mode), 0o500)

    def test_archive_requires_syncing_both_directories(self):
        src = self.make("src")
        review = self.plan(src, archive=[src])
        synced = []
        def sync(fd):
            st = os.fstat(fd)
            if stat.S_ISDIR(st.st_mode):
                synced.append(st.st_ino)
                if len(synced) == 2:
                    raise OSError("parent directory sync failed")
        with patch.object(os, "fsync", sync), self.assertRaises(OSError):
            self.recover_copy(src)
        self.assertEqual(len(synced), 2)
        self.assertEqual(synced[-1], self.base.stat().st_ino)
        self.assertNotEqual(*synced)
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertTrue((src / "data").exists())
        self.assertFalse(list(self.base.glob("gitnexus-offload-*")))

    def test_copy_with_names_sorting_before_dot(self):
        src = self.make("src")
        (src / "-result").write_text("kept")
        (src / " leading space").mkdir()
        dest = self.recover_copy(src)
        self.assertEqual((dest / "-result").read_text(), "kept")
        self.assertTrue((dest / " leading space").is_dir())

    def test_recovery_keeps_build_order_and_directory_times(self):
        src = self.make("src")
        (src / "build").mkdir()
        (src / "build/object").touch()
        stamps = {"build/object": 1700000000000000000, "data": 1700000000000900000,
                  "build": 1690000000000000000, ".": 1680000000000000000}
        for name, value in stamps.items():
            os.utime(src / name, ns=(value, value))
        dest = self.recover_copy(src)
        for name in stamps:
            self.assertEqual((src / name).stat().st_mtime_ns, (dest / name).stat().st_mtime_ns)

    def test_recovery_rejects_linked_member_before_creating_destination(self):
        folder = self.base / "saved"
        folder.mkdir(mode=0o700)
        (folder / "manifest.json").symlink_to(self.repo / "package.json")
        (folder / "copy.tar.gz").touch()
        dest = self.base / "restored"
        with self.assertRaisesRegex(ValueError, "private archive file"):
            mac.restore(folder, dest)
        self.assertFalse(dest.exists())

    def test_recovery_rejects_nonprivate_archive(self):
        folder = self.base / "private copy"
        folder.mkdir(mode=0o700)
        index = folder / "manifest.json"
        index.write_text("{}")
        index.chmod(0o644)
        (folder / "copy.tar.gz").touch(mode=0o600)
        dest = self.base / "unpacked"
        with self.assertRaisesRegex(ValueError, "private archive file"):
            mac.restore(folder, dest)
        self.assertFalse(dest.exists())

    def test_recovery_checks_archive_directory_before_opening_members(self):
        folder = self.base / "gitnexus-offload-private"
        folder.mkdir(mode=0o700)
        folder.chmod(0o750)
        dest = self.base / "out"
        with self.assertRaisesRegex(ValueError, "private archive directory"):
            mac.restore(folder, dest)
        self.assertFalse(dest.exists())
        folder.chmod(0o700)
        alias = self.base / "backup-link"
        alias.symlink_to(folder)
        with self.assertRaisesRegex(ValueError, "archive directory"):
            mac.restore(alias, dest)
        self.assertFalse(dest.exists())

    def test_failed_recovery_leaves_no_partial_destination(self):
        import receiver
        dest = self.base / "recover"
        folder = self.make("private backup")
        before = set(self.base.iterdir())
        def partial(_folder, destination=None):
            if destination is None:
                return {"members": {}}
            (destination / "partial").touch()
            raise OSError("out of space")
        with patch.object(receiver, "verified_copy", partial), self.assertRaises(OSError):
            mac.restore(folder, dest)
        self.assertEqual(set(self.base.iterdir()), before)
        self.assertTrue((folder / "data").is_file())
        self.assertFalse(dest.exists())

    def test_recovery_refuses_redirects_and_preserves_replaced_reservation(self):
        import receiver
        destination = self.base / "recover here"
        destination.symlink_to(self.repo)
        with patch.object(receiver, "verified_copy", return_value={}):
            with self.assertRaises(ValueError):
                mac.restore(self.root, destination)
            self.assertTrue(destination.is_symlink())
            destination.unlink()
            for error in (OSError, KeyboardInterrupt):
                with patch.object(Path, "rename", side_effect=error), self.assertRaises(error):
                    mac.restore(self.root, destination)
                self.assertFalse(destination.exists())
            def replace_then_fail(*args):
                os.rename(destination, self.base / "reserved")
                destination.mkdir()
                raise OSError("replaced")
            with patch.object(Path, "rename", replace_then_fail), self.assertRaises(OSError):
                mac.restore(self.root, destination)
            self.assertTrue(destination.is_dir())
        self.assertTrue((self.repo / "package.json").is_file())

    def test_failed_archive_keeps_original(self):
        src = self.make("src")
        review = self.plan(src, archive=[src])
        self.assertEqual(review["items"][0]["action"], "archive")
        with patch.object(sys, "platform", "darwin"), self.assertRaises(OSError):
            mac.archive(self.base, review["items"][0], lambda f: f.write(b"corrupt stream"))
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertTrue((src / "data").exists())

    def test_mac_collisions_block_archive_receipt(self):
        for i, pair in enumerate([("Foo", "foo"), ("Caf\u00e9", "Cafe\u0301")]):
            src = self.make(f"copy{i}/src")
            for name in pair:
                (src / name).write_text(name)
            review = self.plan(src, archive=[src])
            row = review["items"][0]
            entries = c.recheck(self.target, review, row)
            def stream(out, source=src, files=entries, stamp=row["fingerprint"]):
                mac.send(str(source), files, stamp, out)
            with patch.object(sys, "platform", "darwin"), self.assertRaises(ValueError):
                mac.archive(self.base, row, stream)
            self.assertEqual(self.apply(review)["removed_bytes"], 0)
            self.assertEqual([name for name in pair if (src / name).exists()], list(pair))
            self.assertFalse(list(self.base.glob("gitnexus-offload-*")))

    def test_result_exit_failure_and_oom(self):
        for code in (0, 130, 1, 137):
            command = [sys.executable, "-c", "import os, pathlib, sys; "
                       "r=pathlib.Path(os.environ['GITNEXUS_TEST_OUTPUT']); "
                       "(r/'screenshots/test.png').touch(); (r/'inputs/src').touch(); "
                       "(r/'traces/probe.zip').touch(); print('confidential-test-output'); "
                       f"sys.exit({code})"]
            info, returned = c.run(self.target, self.repo, command, True)
            self.assertEqual(returned, code)
            self.assertNotIn("confidential-test-output", json.dumps(info))
            self.assertEqual(json.loads(Path(info["receipt"]).read_bytes())["exit_code"], code)
            root = Path(info["outputs"])
            if code:
                for name in ("screenshots/test.png", "inputs/src", "traces/probe.zip", "test.log"):
                    self.assertTrue((root / name).exists())
                self.assertEqual(self.apply(self.plan(root))["removed_bytes"], 0)
            else:
                self.assertFalse(root.exists(), info)
            if code == 137:
                self.assertEqual(info["status"], "failed")
        with patch.object(p, "memory", side_effect=[{"oom_kill": 2}, {"oom_kill": 3}]):
            info, returned = c.run(self.target, self.repo, [sys.executable, "-c", "pass"], True)
        self.assertEqual(returned, 0)
        self.assertTrue(Path(info["outputs"]).exists())
        self.assertEqual(info["cgroup_oom_kills"], 1)

    def test_nested_memory_group_and_lost_counters(self):
        proc = self.base / "proc"
        (proc / "self").mkdir(parents=True)
        (proc / "self/cgroup").write_text("0::/pool/jobs/subgroup\n")
        mount = self.base / "cgroup"
        job = mount / "jobs/subgroup"
        job.mkdir(parents=True)
        (job / "cgroup.procs").write_text(str(os.getpid()) + "\n")
        (job / "memory.events").write_text("oom 11\noom_kill 9\n")
        (job / "memory.current").write_text("400\n")
        (job / "memory.max").write_text("500\n")
        (mount / "memory.events").write_text("oom_kill 42\n")
        with patch.object(p, "PROC", proc), \
                patch.object(p, "mounts", return_value={mount: ("3", "cgroup2", "/pool")}):
            result = SYSTEM_MEMORY()
            self.assertEqual(result["oom_kill"], 9)
            self.assertEqual(result["cgroup_current"], 400)
            self.assertEqual(result["cgroup_max"], 500)
            (job / "cgroup.procs").write_text("")
            self.assertIsNone(SYSTEM_MEMORY()["oom_kill"])
        for after, group in ((None, [1, 1]), (1, [1, 1]), (4, [1, 2])):
            counters = [{"oom_kill": 4, "group": [1, 1]}, {"oom_kill": after, "group": group}]
            with patch.object(p, "memory", side_effect=counters):
                info, code = c.run(self.target, self.repo, [sys.executable, "-c", "pass"], True)
            self.assertEqual(code, 0)
            self.assertIsNone(info["cgroup_oom_kills"])
            self.assertEqual(info["status"], "memory counters unavailable")
            self.assertTrue(Path(info["outputs"]).is_dir())

    def test_scratch_log_link_must_point_to_an_inventoried_regular_sibling(self):
        command = """import os, pathlib, sys
folder = pathlib.Path(os.environ["TMPDIR"]) / "cursor-agent-logs-1000"
folder.mkdir()
log = folder / "session.log"
log.touch()
link = folder / "latest.log"
link.symlink_to({"local": log, "external": pathlib.Path(sys.argv[2]), "directory": folder}[sys.argv[1]])
"""
        keep = self.repo / "package.json"
        before = keep.read_bytes()
        for kind in ("local", "external", "directory"):
            info, status = c.run(self.target, self.repo, [sys.executable, "-c", command, kind, str(keep)], True)
            self.assertEqual(status, 0)
            self.assertEqual(Path(info["outputs"]).exists(), kind != "local")
            self.assertEqual(keep.read_bytes(), before)

    def test_worker_and_external_queue(self):
        src = """import os,pathlib,subprocess,sys
q=pathlib.Path(os.environ['GITNEXUS_TEST_QUEUE'])/'queued'
q.touch()
subprocess.Popen([sys.executable, '-c', 'import time,os,sys; time.sleep(.35);os.unlink(sys.argv[1])', str(q)])
"""
        start = time.monotonic()
        info, code = c.run(self.target, self.repo, [sys.executable, "-c", src], True, wait=3)
        self.assertGreater(time.monotonic() - start, .33)
        self.assertEqual(code, 0)
        self.assertFalse(Path(info["outputs"]).exists(), info)
        pending = "import os,pathlib;(pathlib.Path(os.environ['GITNEXUS_TEST_QUEUE'])/'queued').touch()"
        info, code = c.run(self.target, self.repo, [sys.executable, "-c", pending], True, wait=0)
        self.assertEqual(info["status"], "pending")
        self.assertTrue(Path(info["outputs"]).exists())
        failed = pending.replace("'queued'", "'job.failed'")
        info, code = c.run(self.target, self.repo, [sys.executable, "-c", failed], True, wait=1)
        self.assertEqual((code, info["status"]), (0, "failed"))
        self.assertTrue(Path(info["outputs"]).exists())

    def test_late_failure_preserves_evidence_and_the_leader_result(self):
        (self.repo / "worker.py").write_text("""import os, pathlib, sys, time
for _ in range(500):
    if os.getppid() != int(sys.argv[2]):
        break
    time.sleep(.01)
else:
    sys.exit(8)
out = pathlib.Path(os.environ['GITNEXUS_TEST_OUTPUT'])
for name in ('worker.log', 'traces/log.zip', 'screenshots/case.png', 'inputs/request'):
    (out / name).touch()
pathlib.Path(sys.argv[1]).unlink()
sys.exit(7)
""")
        command = """import os, pathlib, subprocess, sys
q = pathlib.Path(os.environ['GITNEXUS_TEST_QUEUE']) / 'queued'
q.touch()
subprocess.Popen([sys.executable, 'worker.py', str(q), str(os.getpid())], start_new_session=True)
"""
        with subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"],
                              stdin=subprocess.PIPE) as unrelated:
            try:
                info, code = c.run(self.target, self.repo, [sys.executable, "-c", command], True, wait=5)
                self.assertIsNone(unrelated.poll())
            finally:
                unrelated.stdin.close()
        self.assertEqual((code, info["status"]), (0, "failed"))
        self.assertEqual(list(info["worker_failures"].values()), [7])
        self.assertEqual(info["leader_exit_code"], 0)
        self.assertGreaterEqual(len(info["children"]), 2)
        out = Path(info["outputs"])
        for name in ("worker.log", "traces/log.zip", "screenshots/case.png", "inputs/request"):
            self.assertTrue((out / name).is_file())
        self.assertEqual(self.apply(self.plan(out))["removed_bytes"], 0)

    def test_worker_supervision_unavailable_retains_outputs(self):
        with patch.object(c, "direct_children", side_effect=PermissionError):
            info, code = c.run(self.target, self.repo, [sys.executable, "-c", "pass"], True)
        self.assertEqual((code, info["status"]), (0, "pending"))
        self.assertTrue(Path(info["outputs"]).exists())

    def test_backing_disk_and_new_output(self):
        table = {Path("/"): ("1", "overlay", "/"), self.repo: ("2", "ext4", "/vol")}
        fs = SimpleNamespace(f_blocks=157*2**30, f_frsize=1, f_bavail=31*2**30)
        with patch.object(Path, "stat", side_effect=[SimpleNamespace(st_dev=1), SimpleNamespace(st_dev=2)]), \
                patch.object(os, "statvfs", return_value=fs):
            sample = p.disks([Path("/"), self.repo], table)
        self.assertEqual(len(sample), 1)
        self.assertEqual(sample[0]["free"], 31*2**30)
        review = self.plan(self.cache)
        real = c.remove_exact
        def regenerate(*args):
            real(*args)
            self.make("node-compile-cache")
        readings = [[{"device": 1, "free": 301}], [{"device": 1, "free": 348}]]
        with patch.object(c, "remove_exact", regenerate), patch.object(p, "disks", side_effect=readings):
            result = self.apply(review)
        self.assertEqual(result["after"][0]["net_free_gain"], 47)
        self.assertGreater(result["removed_bytes"], 47)
        self.assertEqual(result["new_or_changed"][0]["path"], str(self.cache))
        self.assertTrue(self.cache.exists())

    def test_equal_capacity_preserves_separate_device_readings(self):
        table = {Path("/"): ("1", "overlay", "/"), self.repo: ("2", "ext4", "/vol")}
        devices = [SimpleNamespace(st_dev=n) for n in (1, 2)]
        def space(free):
            return SimpleNamespace(f_blocks=157 * 2**30, f_frsize=1, f_bavail=free)
        with patch.object(Path, "stat", side_effect=devices), \
                patch.object(os, "statvfs", side_effect=[space(301), space(780)]):
            before = p.disks([Path("/"), self.repo], table)
        with patch.object(Path, "stat", side_effect=devices), \
                patch.object(os, "statvfs", side_effect=[space(348), space(770)]):
            after = p.disks([Path("/"), self.repo], table)
        self.assertEqual(len(before), 1)
        self.assertEqual(before[0]["possible_aliases"][0]["free"], 780)
        review = self.plan(self.cache)
        with patch.object(p, "disks", side_effect=[before, after]):
            report = self.apply(review)
        self.assertEqual(report["after"][0]["net_free_gain"], 47)
        self.assertEqual(report["after"][0]["possible_aliases"][0]["net_free_gain"], -10)
        with patch.object(Path, "stat", return_value=devices[0]), \
                patch.object(os, "statvfs", return_value=space(800)) as read:
            shared = p.disks([Path("/"), self.repo], table)
        read.assert_called_once()
        self.assertEqual(len(shared[0]["mounts"]), 2)

    def test_cli_private_plan_quote_safe_and_second_apply(self):
        def cli(*args):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                status = c.main(["--repo", str(self.repo), *args])
            self.assertEqual(status, 0)
            return json.loads(output.getvalue())

        other = self.make("worker's space\nand newline/node-compile-cache")
        before = p.scan(self.root, p.mounts(), [100])[0]
        review = cli("plan", "--finished-run", str(self.root), str(other))
        self.assertEqual(before, p.scan(self.root, p.mounts(), [100])[0])
        self.assertEqual(review["items"][0]["path"], str(other))
        file = self.base / "plan's file"
        file.write_text(json.dumps(review))
        for expected in [True, False]:
            report = cli("apply", str(file), "--approve", review["id"])
            self.assertEqual(report["removed_bytes"] > 0, expected)
            self.assertTrue(self.cache.exists())

    def test_review_plan_requires_private_directory_and_single_regular_file(self):
        folder = self.base / "review"
        folder.mkdir(mode=0o700)
        path = folder / "plan"
        review = self.plan(self.cache)
        path.write_text(json.dumps(review))
        self.assertEqual(p.read_plan(path), review)
        alias = self.base / "alias"
        alias.symlink_to(folder)
        with self.assertRaises(ValueError):
            p.read_plan(alias / path.name)
        link = folder / "link"
        link.symlink_to(path)
        with self.assertRaises(ValueError):
            p.read_plan(link)
        folder.chmod(0o750)
        with self.assertRaises(ValueError):
            p.read_plan(path)
        folder.chmod(0o700)
        os.link(path, folder / "second")
        with self.assertRaises(ValueError):
            p.read_plan(path)
        self.assertTrue(self.cache.is_dir())

    def test_scratch_must_be_private_unlinked_and_outside_worktrees(self):
        shared = self.base / "shared"
        shared.mkdir()
        shared.chmod(0o750)
        alias = self.base / "alias"
        alias.symlink_to(self.root)
        for parent in (shared, alias, self.repo / "scratch"):
            with self.subTest(parent=parent), patch.object(c, "BASES", (parent,)):
                with self.assertRaises((ValueError, OSError)):
                    c.private_scratch(self.target)
        self.assertFalse((self.repo / "scratch").exists())
        self.assertFalse(list(self.root.glob("gitnexus-test-*")))
        parent = self.base / "private"
        with patch.object(c, "BASES", (parent,)):
            self.assertEqual(c.private_scratch(self.target).parent, parent)
        self.assertEqual(parent.stat().st_mode & 0o777, 0o700)

    def test_launch_requires_explicit_program_and_preserves_arguments(self):
        args = ["--repo", str(self.repo), "run", "--cleanup-on-success"]
        with self.assertRaises(ValueError):
            c.main([*args, "python3"])
        label = "worker's output with spaces"
        script = self.repo / "test runner.py"
        script.write_text("import sys; sys.exit(7 if sys.argv[1] == " + repr(label) + " else 2)")
        with contextlib.redirect_stdout(io.StringIO()) as output:
            code = c.main([*args, "--", "python3", str(script), label])
        self.assertEqual(code, 7)
        info = json.loads(output.getvalue())
        self.assertNotIn(label, output.getvalue())
        self.assertTrue(Path(info["outputs"]).is_dir())
        untrusted = self.base / "unsafe"
        untrusted.touch(mode=0o700)
        with self.assertRaises(ValueError):
            c.test_program([str(untrusted)], self.repo, self.repo)

    def test_cli_rejects_command_strings_before_starting_a_run(self):
        args = ["--repo", str(self.repo), "run", "--"]
        with patch.object(c, "run", side_effect=AssertionError("unexpected launch")):
            for arg in ("two\nlines", "inline; command", "input | output"):
                with self.subTest(arg=arg), self.assertRaises(ValueError):
                    c.main([*args, "python3", arg])
        self.assertFalse(list(self.base.glob("gitnexus-test-*")))

    def test_retry_evidence_for_partial_and_failed_browsers(self):
        area = self.repo / ".worktrees/deliver-evidence"
        for suffix, code in (("4172/verify/web-screen", 130), ("4879/first", 1), ("4879/second", 1)):
            run = area / suffix
            src = self.make(run / "src")
            (run / "deps").mkdir()
            log = run / "browser.log"
            log.write_text("sensitive log contents")
            for step in ("web-types", "web-build", "web-tests"):
                (run / (step + ".exit")).write_text("0")
            (run / "browser.exit").write_text(str(code))
            cache = self.make(run / "node-compile-cache")
            for ready in c.READY:
                (run / ready).touch()
            review = c.plan(self.target, [cache], [run], [src])
            self.assertTrue(all("retry" in row["reason"] for row in review["items"]))
            self.assertNotIn("sensitive log contents", json.dumps(review))
            self.assertEqual(self.apply(review)["removed_bytes"], 0)
            for ready in c.READY:
                (run / ready).unlink()
            self.assertEqual(self.apply(c.plan(self.target, [cache], [run], [src]))["removed_bytes"], 0)
            self.assertTrue(all(f.exists() for f in (log, src / "data", cache, run / "deps")))

    def test_private_run_receipt_and_changes_after_success(self):
        command = [sys.executable, "-c", """import os, pathlib, sys
o = pathlib.Path(os.environ["GITNEXUS_TEST_OUTPUT"])
for key in ("TMPDIR","NODE_COMPILE_CACHE","GITNEXUS_HOME","GITNEXUS_STORAGE_PATH",
            "GITNEXUS_EMBEDDING_RUNTIME_DIR","PLAYWRIGHT_HTML_OUTPUT_DIR"):
 assert pathlib.Path(os.environ[key]).is_relative_to(o)
assert sys.argv[-2:] == ["--output",str(o/"results")]
"""]
        info, status = c.run(self.target, self.repo, command, playwright=True, isolated_index=True)
        self.assertEqual(status, 0)
        path = Path(info["outputs"])
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(info["owner"], os.getuid())
        self.assertIn(info["leader"], info["children"])
        self.assertEqual(info["worktree"], str(self.repo))
        self.assertEqual(self.plan(path)["items"][0]["action"], "remove")
        # Large test suites can observe thousands of short-lived workers.
        receipt = Path(info["receipt"])
        info["children"] = {n: n + 10000000 for n in range(5000)}
        receipt.write_text(json.dumps(info))
        self.assertGreater(receipt.stat().st_size, 65536)
        self.assertEqual(self.plan(path)["items"][0]["action"], "remove")
        (path / "user.json").write_text("{}")
        review = self.plan(path)
        self.assertIn("changed since", review["items"][0]["reason"])
        self.assertEqual(self.apply(review)["removed_bytes"], 0)
        self.assertTrue((path / "user.json").exists())

    def test_real_watcher_outlives_leader(self):
        # Wait for the receipt to acknowledge the watcher after the leader exits.
        (self.repo / "watch.py").write_text("""import json, os, time
from pathlib import Path
receipt = Path(os.environ['GITNEXUS_TEST_OUTPUT']).parent / 'run.json'
for _ in range(600):
    data = json.loads(receipt.read_text())
    if str(os.getpid()) in data['children'] and not Path('/proc', str(data['leader'])).exists():
        Path('finished').touch()
        break
    time.sleep(.01)
else:
    raise SystemExit(1)
""")
        source = "import subprocess, sys; subprocess.Popen([sys.executable, 'watch.py'])"
        def spawned():
            paths = []
            for proc in Path("/proc").iterdir():
                if proc.name.isdigit():
                    try:
                        if str(self.base) in os.readlink(proc / "cwd"):
                            paths.append(proc)
                    except OSError:
                        continue  # The process exited or belongs to another account.
            return paths
        with patch.object(p, "pids", spawned):
            info, code = c.run(self.target, self.repo, [sys.executable, "-c", source], True, wait=8)
        self.assertTrue((self.repo / "finished").is_file())
        self.assertGreaterEqual(len(info["children"]), 2)
        self.assertEqual(code, 0)
        self.assertFalse(Path(info["outputs"]).exists())

    def test_state_drafts_user_files_and_volumes(self):
        for i, name in enumerate([".git", ".agents", ".claude", ".codex", "SKILL.md", "notes.txt",
                                  "trace.zip", "evidence.log", ".env.local", "node_modules", "registry.json",
                                  "resume.json", "notes", "README"]):
            cache = self.make(str(i) + "/node-compile-cache")
            (cache / name).touch()
            review = self.plan(cache)
            self.assertEqual(self.apply(review)["removed_bytes"], 0, name)
            self.assertTrue((cache / name).exists())
        with patch.dict(self.target, volumes=[str(self.root)]):
            self.assertIn("volume", self.plan(self.cache)["items"][0]["reason"])
        with patch.object(p, "LIMIT", 1):
            item = self.plan(self.cache)["items"][0]
            self.assertEqual(item["action"], "keep")
            self.assertTrue(item["lower_bound"])
            self.assertFalse(item["inspected"])

    def test_activity_starts_during_recheck(self):
        review = self.plan(self.cache)
        calls = 0
        def activity(roots):
            nonlocal calls
            calls += 1
            return {str(r): {"queued"} if calls >= 2 else set() for r in roots}, set(), True
        with patch.object(p, "activity", activity):
            result = self.apply(review)
        self.assertEqual(result["removed_bytes"], 0)
        self.assertIn("activity", result["results"][0]["reason"])
        with patch.object(p, "activity", return_value=({str(self.root): set()}, set(), False)):
            result = self.apply(review)
        self.assertIn("incomplete", result["results"][0]["reason"])
        self.assertTrue(self.cache.exists())

    def test_fresh_sibling_is_reported_never_removed(self):
        run = self.repo / ".worktrees/deliver-evidence/ship-6e31a07db/4172/verify/web-screen"
        cache = self.make(run / "node-compile-cache")
        review = c.plan(self.target, [cache], [run])
        real = c.remove_exact
        def regenerate(*args):
            real(*args)
            self.make(run / "src")
        with patch.object(c, "remove_exact", regenerate):
            report = self.apply(review)
        self.assertGreater(report["removed_bytes"], 0)
        self.assertEqual(report["new_or_changed"][0]["path"], str(run / "src"))
        self.assertTrue((run / "src/data").exists())

    def test_new_sibling_before_apply_needs_a_new_review(self):
        old = self.make("runtime-old")
        review = self.plan(self.cache)
        fresh = self.make("runtime-new")
        result = self.apply(review)
        self.assertEqual([r["path"] for r in result["new_or_changed"]], [str(fresh)])
        self.assertFalse(self.cache.exists())
        self.assertTrue(old.exists() and fresh.exists())

    def test_remote_boot_and_wrong_user(self):
        target = {k: self.target[k] for k in c.DOCKER_IDENTITY}
        target.update(id="test", volumes=[], context="colima")
        req = dict(argv=["plan", str(self.cache)], docker=target, sources={
            name: Path(c.__file__).with_name(name + ".py").read_text()
            for name in ("probe", "receiver", "offload", "cleanup")})
        def execute():
            return subprocess.run([sys.executable, "-I", "-B", "-c", mac.BOOT], cwd=self.repo,
                                  input=json.dumps(req).encode(), capture_output=True, timeout=10)
        out = execute()
        self.assertEqual(out.returncode, 0)
        self.assertEqual(json.loads(out.stdout)["target"]["docker"], target)
        target["uid"] += 1
        self.assertNotEqual(execute().returncode, 0)
        self.assertTrue(self.cache.exists())

    def test_remote_diagnostics_redact_untrusted_errors_and_keep_test_status(self):
        target = {k: self.target[k] for k in c.DOCKER_IDENTITY}
        target.update(id="fixture", context="colima", volumes=[])
        run = subprocess.run
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as help_exit:
            mac.container_main({"argv": ["plan", "--help"]}, c)
        self.assertEqual(help_exit.exception.code, 0)

        def container(cmd, **kwargs):
            return run([sys.executable, "-I", "-B", "-c", cmd[-1]], cwd=self.repo,
                       timeout=10, **kwargs)

        def check(args, code, message):
            error = io.StringIO()
            with contextlib.redirect_stderr(error):
                self.assertEqual(mac.remote(target, args, None, dest=subprocess.DEVNULL), code)
            self.assertNotIn("private-value", error.getvalue())
            self.assertNotIn("Traceback", error.getvalue())
            if message:
                self.assertIn(message, error.getvalue())
            else:
                self.assertEqual(error.getvalue(), "")

        with patch.object(subprocess, "run", side_effect=container):
            check(["plan", "--private-value"], 2, "arguments")
            target["uid"] += 1
            check(["plan"], 1, "identity")
            target["uid"] -= 1
            with patch.object(mac, "sources", return_value={
                    **mac.sources(), "cleanup": "def main(**kw): return 17"}):
                check(["run", "--", "test"], 17, "")
        failure = SimpleNamespace(returncode=125, stderr=b"docker: private-value\n")
        with patch.object(subprocess, "run", return_value=failure):
            check(["plan"], 125, "Docker")

    def test_mac_apply_four_private_copies_and_a_truncated_stream(self):
        copies = [self.make(f"job {i}/runtime-{i}") for i in range(4)]
        host = self.base / "Mac archives"
        host.mkdir(mode=0o700)
        docker = {k: self.target[k] for k in c.DOCKER_IDENTITY}
        docker.update(id="fixture", context="colima", started="now", volumes=[])
        self.target.update(docker=docker, volumes=[])
        review = self.plan(*copies, archive=copies)
        file = self.base / "review.json"
        file.write_text(json.dumps(review))
        argv = ["offload.py", "--archive-to", str(host), "apply", str(file), "--approve", review["id"]]
        called = []
        def remote(target, args, review, receipts=None, stream=None, dest=None):
            called.append(stream)
            output = SimpleNamespace(buffer=dest) if dest else result
            with contextlib.redirect_stdout(output):
                return c.main(["--repo", str(self.repo), *args], docker=target, reviewed=review,
                              receipts=receipts, stream=stream)
        result = io.StringIO()
        with patch.object(sys, "platform", "darwin"), patch.object(sys, "argv", argv), \
                patch.object(mac, "discover", return_value=(docker, [])), \
                contextlib.redirect_stderr(io.StringIO()):
            with patch.object(mac, "remote", return_value=1), self.assertRaises(ValueError):
                mac.main()
            self.assertTrue(all(x.exists() for x in copies))
            self.assertFalse(list(host.iterdir()))
            with patch.object(mac, "remote", remote):
                self.assertEqual(mac.main(), 0)
        self.assertEqual(len(called), 5)
        self.assertTrue(all(not x.exists() for x in copies))
        self.assertEqual(len(list(host.iterdir())), 4)
        self.assertTrue(all(r["result"] == "removed" for r in json.loads(result.getvalue())["results"]))
        for folder in host.iterdir():
            for path in folder.iterdir():
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            mac.restore(folder, self.base / folder.name)
            self.assertTrue((self.base / folder.name / "data").exists())

    def test_bind_appearing_during_mac_transfer_keeps_original(self):
        source = self.make("job/src")
        host = self.base / "private archives"
        host.mkdir(mode=0o700)
        docker = {k: self.target[k] for k in c.DOCKER_IDENTITY}
        docker.update(id="fixture", context="colima", volumes=[])
        self.target.update(docker=docker, volumes=[])
        review = self.plan(source, archive=[source])
        file = self.base / "approved.json"
        file.write_text(json.dumps(review))
        opts = SimpleNamespace(container=None, repo=None, archive_to=host)

        def stream(target, args, reviewed, **kwargs):
            self.assertEqual(kwargs["stream"], str(source))
            mac.send(str(source), c.recheck(self.target, reviewed, review["items"][0]),
                     review["items"][0]["fingerprint"], kwargs["dest"])
            return 0

        with patch.object(sys, "platform", "darwin"), patch.object(mac, "remote", side_effect=stream), \
                patch.object(mac, "discover", return_value=(docker, [str(host)])), \
                contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(ValueError, "bind mount"):
            mac.mac_apply(opts, ["apply", str(file), "--approve", review["id"]], docker, [])
        self.assertTrue((source / "data").exists())
        self.assertEqual(len(list(host.iterdir())), 1)

    def test_real_signal_and_no_exit_code_masking(self):
        kill = "import os, signal; os.kill(os.getpid(), signal.SIGTERM)"
        info, code = c.run(self.target, self.repo, [sys.executable, "-c", kill], True)
        self.assertEqual(code, 143)
        self.assertEqual(info["status"], "interrupted")
        self.assertTrue(Path(info["outputs"], "test.log").is_file())
        replace = os.replace
        def disk_full(*args, **kwargs):
            if (self.base / "trigger").exists():
                raise OSError("no space left")
            return replace(*args, **kwargs)
        with patch.object(os, "replace", disk_full):
            command = [sys.executable, "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).touch(); sys.exit(9)",
                       str(self.base / "trigger")]
            info, code = c.run(self.target, self.repo, command, True)
        self.assertTrue(info["incomplete"])
        self.assertEqual(code, 9)
        self.assertTrue(Path(info["outputs"]).is_dir())

    def test_transient_full_disk_does_not_freeze_the_receipt(self):
        replace = os.replace
        attempts = 0
        def transient(*args, **kwargs):
            nonlocal attempts
            attempts += 1
            if attempts == 2:
                raise OSError("full disk")
            return replace(*args, **kwargs)
        with patch.object(os, "replace", transient):
            run, rc = c.run(self.target, self.repo, [sys.executable, "-c", "raise SystemExit(7)"], True)
        path = Path(run["receipt"])
        receipt = json.loads(path.read_text())
        self.assertEqual((rc, receipt["exit_code"], receipt["status"]), (7, 7, "failed"))
        self.assertFalse((path.parent / "next.json").exists())
        self.assertTrue(Path(receipt["outputs"]).is_dir())

    def test_departed_process_and_inaccessible_process_are_distinct(self):
        for error, retained in ((ProcessLookupError, False), (PermissionError, True)):
            def read(path):
                if path == self.base / "stat":
                    raise error
                return original(path)
            original = Path.read_bytes
            with patch.object(Path, "read_bytes", read), patch.object(p, "pids", return_value=[self.base]):
                receipt = {"leader": 1, "leader_started": 2, "children": {1: 2}}
                self.assertFalse(c.observe_children(receipt))
            self.assertEqual(bool(receipt.get("incomplete")), retained)

    def check_cancel(self, sig, after_leader):
        # The queue keeps the launcher waiting even after the process leader exits.
        worker = """import os, pathlib, signal, sys, time
token = pathlib.Path(os.environ["GITNEXUS_TEST_QUEUE"]) / "waiting"
def done(sig, frame):
    pathlib.Path("caught").write_text(str(sig))
    token.unlink()
    sys.exit(0)
signal.signal(signal.SIGINT, done)
signal.signal(signal.SIGTERM, done)
signal.signal(signal.SIGHUP, done)
token.touch()
pathlib.Path("ready").touch()
time.sleep(2)
token.unlink()
"""
        command = [sys.executable, "-c", worker]
        if after_leader:
            leader = """import pathlib, subprocess, sys, time
subprocess.Popen([sys.executable, "-c", sys.argv[1]])
for _ in range(100):
    if pathlib.Path("ready").exists():
        break
    time.sleep(.01)
"""
            command = [sys.executable, "-c", leader, worker]
        sent = False
        def interrupt_when_ready():
            nonlocal sent
            if not sent and (self.repo / "ready").is_file():
                receipt = next(self.base.glob("gitnexus-test-*/run.json"))
                pid = json.loads(receipt.read_bytes())["leader"]
                if not after_leader or not Path(f"/proc/{pid}").exists():
                    sent = True
                    signal.raise_signal(sig)
            return []
        with patch.object(p, "pids", interrupt_when_ready):
            info, status = c.run(self.target, self.repo, command, True, wait=4)
        self.assertTrue(sent)
        self.assertEqual(status, 128 + sig)
        self.assertEqual(info["status"], "interrupted")
        self.assertEqual((self.repo / "caught").read_text(), str(int(sig)))
        self.assertTrue(Path(info["outputs"], "test.log").is_file())

    def test_leader_handles_signal_and_exits_zero(self):
        self.check_cancel(signal.SIGINT, False)

    def test_hangup_is_forwarded_and_recorded(self):
        previous = signal.signal(signal.SIGHUP, signal.SIG_IGN)
        self.addCleanup(signal.signal, signal.SIGHUP, previous)
        self.check_cancel(signal.SIGHUP, False)

    def test_signal_reaches_worker_after_leader_exit(self):
        self.check_cancel(signal.SIGTERM, True)

    def test_job_activity_in_evidence_and_handoff(self):
        for path in ("cpp-4847-evidence/review-fdee/paired", "deliver-evidence/ship-6e31a07db/4172/runtime-latest"):
            job = self.repo / ".worktrees" / Path(path).parent
            item = self.make(self.repo / ".worktrees" / path)
            logs = job / "handoff"
            logs.mkdir()
            worker = "import pathlib,sys; f=pathlib.Path(sys.argv[1]).open('w'); print('ready',flush=True); sys.stdin.read()"
            with subprocess.Popen([sys.executable, "-c", worker, str(logs / "output.log")], cwd=item,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
                self.visible.append(Path("/proc") / str(child.pid))
                try:
                    self.assertEqual(child.stdout.readline(), b"ready\n")
                    review = c.plan(self.target, [item], [job], [item])
                    activity = " ".join(review["items"][0]["activity"])
                    self.assertIn("cwd", activity)
                    self.assertIn("open", activity)
                    self.assertEqual(review["items"][0]["action"], "keep")
                finally:
                    child.stdin.close()
            self.assertTrue(item.exists())

    def test_container_driven_mac_archive_and_recovery_without_network(self):
        source = self.make("archived job's/src")
        archive_dir = self.base / "Mac's storage"
        archive_dir.mkdir(mode=0o700)
        plan = self.plan(source, archive=[source])
        file = self.base / "review.json"
        file.write_text(json.dumps(plan))
        args = ["--repo", str(self.repo), "apply", str(file), "--approve", plan["id"],
                "--mac-host", "trusted-fixture", "--archive-to", str(archive_dir)]
        original = mac.mac_command
        with self.assertRaises(ValueError):
            original("-invalid")
        platform = "linux"
        def local_receiver(alias):
            cmd = original(alias)
            self.assertEqual(cmd[-2], "trusted-fixture")
            self.assertIn("-oStrictHostKeyChecking=yes", cmd)
            self.assertIn("-oBatchMode=yes", cmd)
            self.assertNotIn(str(archive_dir), cmd[-1])
            # Replace SSH with only a local Python fixture. Keep the actual receiver.
            python = mac.shlex.split(cmd[-1])
            python[0] = sys.executable
            python[4] = "import sys; sys.platform=" + repr(platform) + "\n" + python[4]
            return python
        with patch.object(mac, "mac_command", local_receiver), \
                patch.object(mac, "host_identity", return_value=self.target) as host, \
                contextlib.redirect_stderr(io.StringIO()) as receipts, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            host.side_effect = ValueError("bind mount")
            with self.assertRaisesRegex(ValueError, "bind mount"):
                c.main(args)
            host.side_effect = None
            with self.assertRaises(ValueError):
                c.main(args)
            self.assertTrue((source / "data").exists())
            self.assertEqual(list(archive_dir.iterdir()), [])
            platform = "darwin"
            decode = json.loads
            def lose_receipt(raw, *args, **kwargs):
                if isinstance(raw, bytes) and raw.startswith(b'["/'):
                    raise ValueError("lost reply")
                return decode(raw, *args, **kwargs)
            with patch.object(json, "loads", lose_receipt), self.assertRaises(ValueError):
                c.main(args)
            pending = json.loads(receipts.getvalue())["unconfirmed_archive"]
            self.assertEqual(mac.verified_copy(Path(pending))["original"], str(source))
            self.assertTrue((source / "data").is_file())
            receipts.seek(0)
            receipts.truncate()
            host.side_effect = [self.target, ValueError("bind mount")]
            with self.assertRaisesRegex(ValueError, "bind mount"):
                c.main(args)
            self.assertTrue((source / "data").exists())
            self.assertEqual(host.call_args.args[2], [json.loads(receipts.getvalue())["verified_archive"]])
            host.side_effect = None
            receipts.seek(0)
            receipts.truncate()
            self.assertEqual(c.main(args), 0)
            folder = json.loads(receipts.getvalue())["verified_archive"]
            self.assertGreater(json.loads(output.getvalue())["removed_bytes"], 0)
            self.assertFalse(source.exists())
            dest = archive_dir / "recovered"
            with patch.object(sys, "argv", ["offload.py", "--mac-host", "trusted-fixture",
                                            "restore", folder, str(dest)]):
                self.assertEqual(mac.main(), 0)
            self.assertEqual((dest / "data").read_bytes(), b"x" * 10000)

    def test_stalled_archive_receiver_never_authorizes_removal(self):
        source = self.make("slow transfer/src")
        (source / "data").write_bytes(os.urandom(1024 * 1024))
        review = self.plan(source, archive=[source])
        archive = self.base / "pending"
        args = SimpleNamespace(mac_host="trusted-fixture", archive_to=self.base)
        receiver = """import json,sys,time
stage, folder = sys.argv[1:]
req = json.loads(sys.stdin.buffer.readline())
if stage != 'ready':
    print(json.dumps({'ready': folder}), flush=True)
    if stage != 'stream':
        sys.stdin.buffer.read()
        if stage == 'exit':
            print(json.dumps([folder, json.loads(req['args'][2])['fingerprint']]), flush=True)
if stage in ('ready', 'receipt'):
    print('[', end='', flush=True)
time.sleep(2)
"""
        for stage in ("ready", "stream", "receipt", "exit"):
            cmd = [sys.executable, "-I", "-S", "-c", receiver, stage, str(archive)]
            with self.subTest(stage=stage), patch.object(mac, "TRANSFER_TIMEOUT", 0.5), \
                    patch.object(mac, "host_identity", return_value=self.target), \
                    patch.object(mac, "mac_command", return_value=cmd), \
                    contextlib.redirect_stderr(io.StringIO()) as error:
                with self.assertRaises((TimeoutError, subprocess.TimeoutExpired)):
                    c.push_archives(self.target, args, review)
                self.assertTrue((source / "data").exists())
                if stage != "ready":
                    self.assertEqual(json.loads(error.getvalue())["unconfirmed_archive"], str(archive))

    def test_volume_requires_host_visibility_even_when_local_processes_idle(self):
        job = self.repo / ".worktrees/deliver-evidence/4172"
        cache = self.make(job / "node-compile-cache")
        table = p.mounts()
        table[self.repo] = ("11", "ext4", "/docker/volumes/dev/_data")
        with patch.object(p, "mounts", return_value=table):
            row = c.plan(self.target, [cache], [job])["items"][0]
            self.assertEqual(row["action"], "keep")
            self.assertFalse(row["inspected"])
            self.assertIn("volume", " ".join(row["activity"]))
            self.assertGreater(row["allocated_bytes"], 0)
            self.assertTrue(cache.is_dir())

    def test_volume_consumers_include_paused_jobs_and_bind_aliases(self):
        source = "/docker/volumes/dev/_data"
        volume = {"Type": "volume", "Source": source, "Name": "dev", "Destination": "/checkout"}
        others = []
        def output(*args):
            if "context" in args:
                return "colima"
            if "ps" in args:
                self.assertIn("status=paused", args)
                return "dev\nother"
            if "volume" in args:
                return "local"
            if "inspect" in args:
                mounts = [volume] if args[-1] == "dev" else others
                return "\t".join(map(json.dumps, [args[-1], "/fixture", "started", "/checkout", mounts]))
            return json.dumps({"repo": "/checkout", "npm": "/home/test/.npm"})
        with patch.object(mac, "output", output):
            self.assertEqual(mac.discover("dev")[0]["exclusive"], ["/checkout"])
            base = self.base / "private archives"
            base.mkdir(mode=0o700)
            alias = self.base / "alias"
            alias.symlink_to(base)
            for bind in (self.base, alias, base / "nested"):
                others[:] = [{"Type": "bind", "Source": str(bind)}]
                target, binds = mac.discover("dev")
                self.assertEqual(binds, [str(bind)])
                with self.assertRaisesRegex(ValueError, "bind mount"):
                    mac.receive_approved(target, [], {"items": []}, base, binds)
                with patch.object(mac, "discover", return_value=(target, binds)), \
                        self.assertRaisesRegex(ValueError, "bind mount"):
                    mac.checked_host("/checkout", [str(base)])
            for other in (volume, {"Type": "bind", "Source": source + "/jobs"},
                          {"Type": "bind", "Source": "/docker/volumes"}):
                others[:] = [other]
                self.assertEqual(mac.discover("dev")[0]["exclusive"], [])
        with patch.object(mac, "output", return_value=""):
            self.assertFalse(mac.exclusive_volume(["docker"], volume, [volume]))

    def test_container_mount_recheck_before_apply(self):
        job = self.repo / ".worktrees/cpp-4847-evidence/paired"
        cache = self.make(job / "node-compile-cache")
        table = p.mounts()
        table[self.repo] = ("12", "ext4", "/docker/volumes/dev/_data")
        target = {key: self.target[key] for key in c.DOCKER_IDENTITY}
        target.update(volumes=[str(self.repo)], exclusive=[str(self.repo)], id="dev")
        args = ["--repo", str(self.repo), "--verify-docker-via", "trusted-fixture"]
        file = self.base / "verified-review.json"
        with patch.object(p, "mounts", return_value=table), \
                patch.object(mac, "host_identity", return_value=target) as host:
            with contextlib.redirect_stdout(io.StringIO()) as result:
                c.main([*args, "plan", "--finished-run", str(job), str(cache)])
            review = json.loads(result.getvalue())
            self.assertEqual(review["items"][0]["action"], "remove")
            file.write_text(json.dumps(review))
            apply = [*args, "apply", str(file), "--approve", review["id"]]
            host.side_effect = [target, {**target, "exclusive": []}]
            with self.assertRaisesRegex(ValueError, "volume users"):
                c.main(apply)
            self.assertTrue(cache.is_dir())
            host.side_effect = [{**target, "namespace": "changed"}]
            with self.assertRaisesRegex(ValueError, "owner or worktree"):
                c.main(apply)
            self.assertTrue(cache.is_dir())
            host.side_effect = [target, target]
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(c.main(apply), 0)
            self.assertFalse(cache.exists())

    def test_named_workspace_and_npm_leaves_and_foreign_mounts(self):
        job = self.repo / ".worktrees/cpp-4847-evidence/review-fdee"
        eligible = self.make(job / f"gitnexus-analyzer-identity-{os.getuid()}")
        nested = self.make(job / "attached/node-compile-cache")
        table = p.mounts()
        mounts = (self.repo, c.NPX.parent, job / "attached")
        for i, mount in enumerate(mounts):
            table[mount] = (str(i), "ext4", f"/docker/volumes/fixture{i}/_data")
        docker = {"exclusive": [str(self.repo), str(c.NPX.parent)]}
        with patch.object(p, "mounts", return_value=table), \
                patch.dict(self.target, volumes=list(map(str, mounts)), docker=docker):
            review = c.plan(self.target, [eligible, nested], [job])
            rows = {x["path"]: x for x in review["items"]}
            self.assertEqual(rows[str(eligible)]["action"], "remove")
            self.assertIn("volume", rows[str(nested)]["reason"])
            self.assertEqual(self.apply(review)["removed_bytes"], rows[str(eligible)]["allocated_bytes"])
            self.assertTrue(nested.is_dir() and self.repo.is_dir())

    def test_actual_container_process_check_for_private_run(self):
        with patch.object(p, "pids", SYSTEM_PIDS):
            info, status = c.run(self.target, self.repo, [sys.executable, "-c", "print(41+1)"], True)
        self.assertEqual(status, 0)
        out = Path(info["outputs"])
        if info.get("retained"):
            self.assertTrue(out.exists())
            self.assertIn("process inspection incomplete", info["retained"])
        else:
            self.assertFalse(out.exists())
            self.assertGreater(info["cleanup"]["removed_bytes"], 0)

    def test_container_inspection_fallback_uses_only_numeric_proc_paths(self):
        proc = Path("/proc/8888")
        with patch.object(Path, "is_file", return_value=True), \
                patch.object(Path, "read_bytes", return_value=b"Uid:\t0\t0\t0\t0\n"), \
                patch.object(subprocess, "check_output", side_effect=[
                    b"/proc/8888/cwd\0/\0/proc/8888/fd/4\0/path with spaces\0",
                    b"/proc/8888/maps:/mapped file\n"]) as check, \
                patch.dict(os.environ, GITNEXUS_CLEANUP_NO_SUDO=""):
            links, maps = p.container_paths([proc])
            self.assertEqual(links[proc / "fd/4"], "/path with spaces")
            self.assertEqual(len(maps), 1)
            for call, tool in zip(check.call_args_list, ("find", "grep")):
                self.assertEqual(call.args[0][:5], ["/usr/bin/sudo", "-n", "-k", "--", "/usr/bin/" + tool])
                self.assertFalse(any(self.root.name in str(x) for x in call.args[0]))
            for other in (self.root, Path("/proc/other")):
                with self.assertRaises(PermissionError):
                    p.container_paths([other])
            os.environ["GITNEXUS_CLEANUP_NO_SUDO"] = "1"
            with self.assertRaises(PermissionError):
                p.container_paths([proc])
            self.assertEqual(check.call_count, 2)

    def test_queued_worker_with_attached_short_option(self):
        review = self.plan(self.cache)
        alias = self.repo / "worker's next"
        alias.symlink_to(self.cache, target_is_directory=True)
        for value in ("-C" + str(self.root), "-I" + str(self.cache),
                      "-C" + os.path.relpath(self.root, self.repo),
                      "--cwd=" + str(alias), alias.name, "-I" + alias.name + "/future/file"):
            with self.subTest(value=value), subprocess.Popen(
                    [sys.executable, "-c", "import sys; print(1,flush=True); sys.stdin.read()", value],
                    cwd=self.repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
                self.visible.append(Path("/proc") / str(worker.pid))
                try:
                    self.assertEqual(worker.stdout.readline(), b"1\n")
                    self.assertIn("queued", " ".join(self.plan(self.cache)["items"][0]["activity"]))
                    self.assertEqual(self.apply(review)["removed_bytes"], 0)
                finally:
                    worker.stdin.close()
            self.assertTrue(self.cache.exists())
        self.assertTrue(alias.is_symlink())

    def test_unresolvable_queued_alias_prevents_apply(self):
        review = self.plan(self.cache)
        alias = self.repo / "circular-link"
        alias.symlink_to(alias)
        with subprocess.Popen([sys.executable, "-c", "import sys; print(1,flush=True); sys.stdin.read()",
                               alias.name], cwd=self.repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
            self.visible.append(Path("/proc") / str(worker.pid))
            try:
                self.assertEqual(worker.stdout.readline(), b"1\n")
                self.assertIn(c.NO_VISIBILITY, self.plan(self.cache)["items"][0]["reason"])
                self.assertEqual(self.apply(review)["removed_bytes"], 0)
            finally:
                worker.stdin.close()
        self.assertTrue(self.cache.exists())

    def test_queued_shell_with_embedded_relative_path(self):
        import shlex
        for name in ("gitnexus-job", "gitnexus-worker's batch"):
            with self.subTest(name=name):
                job = self.base / name
                cache = self.make(job / self.cache.name)
                review = c.plan(self.target, [cache], [job])
                self.assertEqual(review["items"][0]["action"], "remove")
                relative = (cache / "01b65814").relative_to(self.base)
                script = "echo ready; read -r token && cat " + shlex.quote(str(relative))
                with subprocess.Popen(["sh", "-c", script], cwd=self.base,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
                    self.visible.append(Path("/proc") / str(worker.pid))
                    try:
                        self.assertEqual(worker.stdout.readline(), b"ready\n")
                        row = c.plan(self.target, [cache], [job])["items"][0]
                        self.assertIn("queued", " ".join(row["activity"]))
                        self.assertNotIn("token", json.dumps(row))
                        self.assertEqual(self.apply(review)["removed_bytes"], 0)
                    finally:
                        worker.stdin.close()
                self.assertTrue(cache.exists())

    def test_idle_flock_waiter_and_live_queue_argument(self):
        import fcntl
        review = self.plan(self.cache)
        source = """import fcntl, sys
with open(sys.argv[1]) as f:
 print('queued', flush=True)
 fcntl.flock(f, fcntl.LOCK_EX)
"""
        data = self.cache / "01b65814"
        with data.open() as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            with subprocess.Popen([sys.executable, "-c", source, str(data)], cwd=self.repo,
                                  stdout=subprocess.PIPE) as waiter:
                self.visible.append(Path("/proc") / str(waiter.pid))
                try:
                    self.assertEqual(waiter.stdout.readline(), b"queued\n")
                    self.assertIsNone(waiter.poll())
                    item = self.plan(self.cache)["items"][0]
                    self.assertIn("queued", " ".join(item["activity"]))
                    self.assertEqual(self.apply(review)["removed_bytes"], 0)
                finally:
                    fcntl.flock(held, fcntl.LOCK_UN)
        self.assertTrue(data.is_file())

    def test_modified_or_unrecognized_skills_in_npx_are_kept(self):
        repo_skill = self.repo / "gitnexus/skills/gitnexus-review/SKILL.md"
        repo_skill.parent.mkdir(parents=True)
        repo_skill.write_text("official")
        items = []
        for n, text in enumerate(["official", "private work"]):
            d = c.NPX / (str(n + 3) * 16)
            (d / "node_modules" / repo_skill.relative_to(self.repo).parent).mkdir(parents=True)
            (d / "node_modules" / repo_skill.relative_to(self.repo)).write_text(text)
            (d / "package.json").write_text('{"dependencies":{"gitnexus":"1.6.12"}}')
            (d / "node_modules/gitnexus/package.json").write_text('{"name":"gitnexus"}')
            items.append(d)
        with self.assertRaises(ValueError):
            c.plan(self.target, [], [self.root])
        review = c.plan(self.target, [])
        self.assertNotIn("private work", json.dumps(review))
        self.assertTrue(all(d.exists() for d in items))
        self.apply(review)
        self.assertFalse(items[0].exists())
        self.assertTrue(items[1].exists())

    def test_gitnexus_source_folder_is_not_a_graph_store(self):
        src = self.root / "src"
        core = src / "gitnexus/src/core/lbug"
        core.mkdir(parents=True)
        (core / "conn-lock.ts").touch()
        self.assertEqual(self.plan(src, archive=[src])["items"][0]["action"], "archive")
        data = core / "database"
        data.touch()
        self.assertEqual(self.plan(src, archive=[src])["items"][0]["action"], "keep")
        data.unlink()
        (src / "lbug").mkdir()
        self.assertEqual(self.plan(src, archive=[src])["items"][0]["action"], "keep")

    def test_real_cache_shapes_and_fresh_receipt_only_second_plan(self):
        caches = self.make(f"tsx-cache-{os.getuid()}"), self.make(f"gitnexus-analyzer-identity-{os.getuid()}")
        (caches[0] / "17987-expiry").touch()
        (caches[1] / ("a" * 64 + ".json")).touch()
        node = self.cache / "v22.23.3-x64-9ac5647c-1000"
        node.mkdir()
        (node / "01b65814").touch()
        nested = caches[1] / "node-compile-cache" / node.name
        nested.mkdir(parents=True)
        (nested / "01b65814").touch()
        unknown = nested / "notes"
        unknown.touch()
        self.assertEqual(self.plan(caches[1])["items"][0]["action"], "keep")
        unknown.unlink()
        npm = self.make("only-installed-cache/_cacache")
        content = npm / "content-v2/sha512/ab/cd"
        content.mkdir(parents=True)
        (content / ("a" * 124)).touch()
        result = self.apply(self.plan(*caches, npm, self.cache))
        self.assertEqual(sum(r["result"] == "removed" for r in result["results"]), 4)
        info, status = c.run(self.target, self.repo, [sys.executable, "-c", "pass"], True)
        self.assertEqual(status, 0)
        self.assertTrue(Path(info["receipt"]).is_file())
        self.assertNotIn(Path(info["receipt"]).parent, c.discover(self.target))
        self.assertEqual(self.apply(c.plan(self.target, []))["removed_bytes"], 0)

    def test_colima_identity_and_ambiguity(self):
        def output(*cmd):
            if "context" in cmd:
                return "colima"
            if "ps" in cmd:
                self.assertIn("status=running", cmd)
                return "a\nb"
            if "inspect" in cmd:
                name = "/fixture-dev" if cmd[-1] == "a" else "/another"
                return "\t".join(map(json.dumps, [cmd[-1], name, "started", "/checkout", []]))
            return json.dumps({"repo": "/checkout", "uid": 1234, "user": "fixture-owner",
                               "npm": "/home/fixture-owner/.npm"})
        with patch.object(mac, "output", output):
            with self.assertRaises(ValueError):
                mac.discover()
            identity, _ = mac.discover("fixture-dev")
        self.assertEqual(identity["context"], "colima")
        self.assertEqual(identity["user"], "fixture-owner")
        self.assertEqual(identity["repo"], "/checkout")


if __name__ == "__main__":
    unittest.main()
