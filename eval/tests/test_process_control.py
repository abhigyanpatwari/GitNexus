"""Process-tree ownership contracts for the workflow benchmark harness."""

from __future__ import annotations

import io
import os
import signal
import sys
import time
import threading
import subprocess
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from workflow_bench import process_control
from workflow_bench.process_control import (
    MAX_TAIL_BYTES,
    ManagedProcessResult,
    mark_cleanup_failure,
    run_managed,
)


PYTHON = sys.executable


def test_cancel_before_spawn_never_starts_the_child(tmp_path):
    event = threading.Event()
    event.set()
    sentinel = tmp_path / "spawned"
    result = run_managed([PYTHON, "-c", f"open({str(sentinel)!r}, 'w').close()"], timeout=60, cancel_event=event)
    assert result.state == "cancelled"
    assert not sentinel.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX signal escalation")
def test_cancel_after_spawn_kills_a_term_ignoring_child():
    event = threading.Event()
    started = time.monotonic()
    result = run_managed(
        [
            PYTHON,
            "-c",
            "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready',flush=True); time.sleep(60)",
        ],
        timeout=60,
        terminate_grace=0.1,
        cancel_event=event,
        stdout_observer=lambda chunk: event.set() if b"ready" in chunk else None,
    )
    assert result.state == "cancelled" and result.forced_kill
    assert not result.timed_out
    assert time.monotonic() - started < 5


@pytest.mark.skipif(os.name == "nt", reason="POSIX parent signals")
@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM])
def test_signal_cancels_active_wave_before_assets_are_released(tmp_path, signum):
    ready = tmp_path / "child-pid"
    assets = tmp_path / "assets"
    assets.write_text("shared")
    # Publish readiness only after the complete PID is visible to the parent.
    command = (
        f"import os,time; from pathlib import Path; ready=Path({str(ready)!r}); "
        "staged=ready.with_suffix('.tmp'); staged.write_text(str(os.getpid())); "
        "staged.replace(ready); time.sleep(60)"
    )
    script = f"""
import json,sys
from pathlib import Path
from workflow_bench.process_control import cancellation_scope, run_managed
from workflow_bench.runner import sweep_task_cells
rows=[]
def run(index, arm):
    if index == 0:
        return {{'resolved': True, 'error_kind': None}}
    result=run_managed([sys.executable, '-c', {command!r}], timeout=60)
    assert Path({str(assets)!r}).exists(), 'assets removed while a worker was active'
    return {{'resolved': False, 'error_kind': result.state}}
with cancellation_scope(handle_signals=True) as event:
    streak, tripped=sweep_task_cells([(i, 'review') for i in range(10)], workers=2, run=run,
        on_start=lambda *args: None, on_record=lambda i,a,r: rows.append([i,r]),
        outage_streak=0, outage_limit=5, cancel_event=event)
Path({str(assets)!r}).unlink()
print(json.dumps({{'rows': rows, 'stopped': event.is_set(), 'tripped': tripped}}))
"""
    process = subprocess.Popen(
        [PYTHON, "-c", script],
        cwd=Path(__file__).resolve().parents[1],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.monotonic() + 10
        while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        assert ready.exists()
        child_pid = int(ready.read_text())
        started = time.monotonic()
        process.send_signal(signum)
        stdout, stderr = process.communicate(timeout=15)
        assert process.returncode == 0, stderr
        assert time.monotonic() - started < 15
        report = json.loads(stdout)
        assert report["stopped"] and not report["tripped"], "cancelled, not an outage"
        assert [row[0] for row in report["rows"]] == [0, 1]
        assert report["rows"][0][1]["resolved"] is True
        assert report["rows"][1][1]["error_kind"] == "cancelled"
        with pytest.raises(ProcessLookupError):
            os.kill(child_pid, 0)
        assert not assets.exists()
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
        if ready.exists():
            try:
                os.killpg(int(ready.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                # Successful cancellation has already reaped this process group.
                pass


def test_managed_process_captures_normal_exit() -> None:
    result = run_managed(
        [PYTHON, "-c", "import sys; print('out'); print('err', file=sys.stderr)"],
        timeout=5,
    )

    assert result.state == "exited"
    assert result.returncode == 0
    assert result.stdout_tail.strip() == "out"
    assert result.stderr_tail.strip() == "err"
    assert not result.timed_out


@pytest.mark.skipif(os.name == "nt", reason="POSIX process-group canary")
def test_timeout_kills_term_ignoring_descendants_before_they_write(tmp_path: Path) -> None:
    sentinel = tmp_path / "late-write"
    script = """
import os, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
subprocess.Popen([
    sys.executable, '-c',
    "import signal,time,pathlib; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(1); pathlib.Path(%r).write_text('escaped')"
])
while True:
    print('still-running', flush=True)
    time.sleep(0.01)
""" % str(sentinel)

    result = run_managed(
        [PYTHON, "-c", script],
        timeout=0.15,
        terminate_grace=0.1,
    )
    time.sleep(1.1)

    assert result.state == "forced-kill"
    assert result.timed_out
    assert result.forced_kill
    assert not sentinel.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX cooperative-TERM canary")
def test_timeout_reports_cooperative_term_without_false_forced_kill() -> None:
    started = time.monotonic()
    result = run_managed(
        [PYTHON, "-c", "import time; time.sleep(10)"],
        timeout=0.15,
        terminate_grace=0.8,
    )

    assert result.state == "timeout"
    assert result.timed_out
    assert not result.forced_kill
    assert result.returncode == -15
    assert time.monotonic() - started < 0.6


def test_stdout_and_stderr_are_bounded_while_the_process_runs() -> None:
    script = """\
import os
for _ in range(40):
    os.write(1, b'o' * 8192)
    os.write(2, b'e' * 8192)
os.write(1, b'OUT-END')
os.write(2, b'ERR-END')
"""
    result = run_managed([PYTHON, "-c", script], timeout=5)

    assert result.state == "exited"
    assert len(result.stdout_tail.encode()) <= MAX_TAIL_BYTES
    assert len(result.stderr_tail.encode()) <= MAX_TAIL_BYTES
    assert result.stdout_tail.endswith("OUT-END")
    assert result.stderr_tail.endswith("ERR-END")


def test_parent_can_capture_one_complete_bounded_stdout_stream() -> None:
    payload = b"event-one\nevent-two\n"
    result = run_managed(
        [PYTHON, "-c", f"import os; os.write(1, {payload!r})"],
        timeout=5,
        capture_stdout_bytes=len(payload),
    )

    assert result.ok
    assert result.stdout_capture == payload
    assert result.stdout_capture_overflow is False


def test_parent_stdout_capture_reports_overflow_without_stopping_drain() -> None:
    result = run_managed(
        [PYTHON, "-c", "import os; os.write(1, b'x' * 1024); os.write(1, b'END')"],
        timeout=5,
        capture_stdout_bytes=64,
    )

    assert result.ok
    assert result.stdout_capture == b"x" * 64
    assert result.stdout_capture_overflow is True
    assert result.stdout_tail.endswith("END")


def test_echo_stdout_streams_child_progress_and_stays_off_by_default(capfd) -> None:
    command = [PYTHON, "-c", "import os; os.write(1, b'[task][arm][run 0] starting\\n')"]

    quiet = run_managed(command, timeout=5)
    assert quiet.ok
    assert "starting" not in capfd.readouterr().err

    echoed = run_managed(command, timeout=5, echo_stdout=True)
    assert echoed.ok
    captured = capfd.readouterr()
    assert "[task][arm][run 0] starting" in captured.err
    # Echoing is a passthrough, not a redirect: the tail stays intact for the
    # caller that reports it after the process ends.
    assert "starting" in echoed.stdout_tail


def test_echo_reaches_the_log_while_the_child_is_still_running(tmp_path: Path, monkeypatch) -> None:
    """Streaming has to be prompt, not merely eventual.

    A sweep emits one line every ~45 minutes. Draining with `read(8192)` still
    delivers every byte, so the tail and the capture look correct — but nothing
    surfaces until the pipe closes, which turns a 15-hour job into a silent one
    and is the whole reason this passthrough exists.

    The child here refuses to exit until the echoed line has been observed, so
    an implementation that only flushes at EOF deadlocks and fails on the
    timeout rather than passing on a technicality.
    """
    released = tmp_path / "echo-observed"

    class Sink:
        def write(self, data: bytes) -> int:
            if b"first-line" in data:
                released.write_text("go")
            return len(data)

        def flush(self) -> None:
            pass

    monkeypatch.setattr(process_control.sys, "stderr", SimpleNamespace(buffer=Sink()))
    script = """
import pathlib, sys, time
sys.stdout.write('first-line\\n')
sys.stdout.flush()
target = pathlib.Path(%r)
for _ in range(400):
    if target.exists():
        break
    time.sleep(0.05)
""" % str(released)

    result = run_managed([PYTHON, "-c", script], timeout=15, echo_stdout=True)

    assert released.exists(), "the line never reached the echo sink while the child ran"
    assert result.ok
    assert "first-line" in result.stdout_tail


def test_incomplete_stdin_delivery_cannot_report_success() -> None:
    result = run_managed(
        [PYTHON, "-c", "import os,time; os.close(0); time.sleep(0.05)"],
        timeout=5,
        stdin_data=b"x" * (4 * 1024 * 1024),
    )

    assert result.returncode == 0
    assert result.state == "input-failure"
    assert not result.ok
    assert "stdin write failed" in (result.detail or "")


@pytest.mark.skipif(os.name == "nt", reason="POSIX inherited-pipe canary")
def test_exited_parent_cannot_leave_an_inherited_pipe_descendant(tmp_path: Path) -> None:
    sentinel = tmp_path / "orphan-write"
    child = (
        "import subprocess,sys; "
        f"subprocess.Popen([sys.executable,'-c',\"import time,pathlib;time.sleep(2);pathlib.Path({str(sentinel)!r}).touch()\"]); "
        "print('parent-done')"
    )

    result = run_managed([PYTHON, "-c", child], timeout=5, terminate_grace=0.1)
    time.sleep(2.1)

    assert result.state == "forced-kill"
    assert result.forced_kill
    assert not sentinel.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX process-group canary")
def test_exited_parent_cannot_leave_a_quiet_descendant(tmp_path: Path) -> None:
    sentinel = tmp_path / "quiet-orphan-write"
    child = (
        "import subprocess,sys; "
        f"subprocess.Popen([sys.executable,'-c',\"import time,pathlib;time.sleep(1);pathlib.Path({str(sentinel)!r}).touch()\"], "
        "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); "
        "print('parent-done')"
    )

    result = run_managed([PYTHON, "-c", child], timeout=5, terminate_grace=0.1)
    time.sleep(1.1)

    assert result.state == "forced-kill"
    assert result.forced_kill
    assert not sentinel.exists()


def _finish_with_exited_group(monkeypatch, *, cancel_during_grace, reap_during_grace):
    # Keep an exited group member waitable until the first poll after SIGSTOP.
    with subprocess.Popen([PYTHON, "-c", "pass"], start_new_session=True) as zombie:
        os.waitid(os.P_PID, zombie.pid, os.WEXITED | os.WNOWAIT)
        killpg = os.killpg
        signals = []
        cancel = threading.Event()

        def signal_group(_pgid, sig):
            if sig == 0 and signals:
                if cancel_during_grace:
                    cancel.set()
                if reap_during_grace:
                    zombie.wait(timeout=2)
            killpg(zombie.pid, sig)
            if sig:
                signals.append(sig)

        monkeypatch.setattr(os, "killpg", signal_group)
        result = run_managed([PYTHON, "-c", "pass"], timeout=5, terminate_grace=0.1, cancel_event=cancel)
    return result, signals


@pytest.mark.skipif(sys.platform != "linux", reason="Linux zombie process group")
def test_unreaped_zombie_group_does_not_need_sigkill():
    with subprocess.Popen([PYTHON, "-c", "pass"], start_new_session=True) as zombie:
        os.waitid(os.P_PID, zombie.pid, os.WEXITED | os.WNOWAIT)
        assert not process_control._kill_remaining_group(zombie.pid, 0.02, None)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux zombie process group")
def test_exited_parent_with_a_group_awaiting_reaping(monkeypatch):
    result, signals = _finish_with_exited_group(monkeypatch, cancel_during_grace=False, reap_during_grace=True)
    assert result.ok
    assert not result.forced_kill
    assert signals == [signal.SIGSTOP]


@pytest.mark.skipif(sys.platform != "linux", reason="Linux zombie process group")
@pytest.mark.parametrize("reap_during_grace", [True, False], ids=["group-reaped", "group-killed"])
def test_cancellation_during_exited_group_cleanup(monkeypatch, reap_during_grace):
    result, signals = _finish_with_exited_group(
        monkeypatch, cancel_during_grace=True, reap_during_grace=reap_during_grace
    )
    assert result.state == "cancelled"
    assert not result.ok
    assert result.forced_kill == (not reap_during_grace)
    assert signals == ([signal.SIGSTOP] if reap_during_grace else [signal.SIGSTOP, signal.SIGKILL])


def test_required_pid_namespace_fails_before_plain_command_starts(tmp_path: Path) -> None:
    sentinel = tmp_path / "started"

    result = run_managed(
        [PYTHON, "-c", f"from pathlib import Path; Path({str(sentinel)!r}).touch()"],
        timeout=5,
        require_pid_namespace=True,
    )

    assert result.state == "ownership-failure"
    assert result.returncode is None
    assert not sentinel.exists()


def test_cleanup_failure_preserves_the_primary_process_state() -> None:
    primary = ManagedProcessResult(
        state="forced-kill",
        returncode=-9,
        stdout_tail="out",
        stderr_tail="err",
        duration_s=1.0,
        timed_out=True,
        forced_kill=True,
    )

    combined = mark_cleanup_failure(primary, OSError("clone busy"))

    assert combined.state == "cleanup-failure"
    assert combined.primary_state == "forced-kill"
    assert "clone busy" in (combined.detail or "")
    assert combined.stdout_tail == "out"


def test_keyboard_interrupt_reaps_owned_process_and_propagates(monkeypatch) -> None:
    class FakeJob:
        def __init__(self) -> None:
            self.terminated = False
            self.closed = False

        def terminate(self) -> None:
            self.terminated = True

        def close(self) -> None:
            self.closed = True

    class InterruptingProcess:
        pid = 424242
        returncode = None
        stdin = None
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def __init__(self) -> None:
            self.waits = 0
            self.killed = False

        def wait(self, timeout=None):
            self.waits += 1
            if self.waits == 1:
                raise KeyboardInterrupt
            self.returncode = -9
            return self.returncode

        def kill(self) -> None:
            self.killed = True

    process = InterruptingProcess()
    job = FakeJob() if os.name == "nt" else None
    killed_groups: list[tuple[int, int]] = []
    monkeypatch.setattr(
        "workflow_bench.process_control._spawn",
        lambda *_args, **_kwargs: (
            process,
            job,
            "windows-job" if os.name == "nt" else "posix-process-group",
        ),
    )
    if os.name != "nt":
        monkeypatch.setattr(
            "workflow_bench.process_control.os.killpg",
            lambda pgid, sig: killed_groups.append((pgid, sig)),
        )

    with pytest.raises(KeyboardInterrupt):
        run_managed([PYTHON, "-c", "pass"], timeout=5)

    if job is not None:
        assert job.terminated
        assert job.closed
    else:
        assert killed_groups == [(process.pid, 9)]
    assert process.waits == 2


def test_pre_wait_keyboard_interrupt_reaps_owned_process_and_propagates(monkeypatch) -> None:
    class FakeJob:
        def __init__(self) -> None:
            self.terminated = False
            self.closed = False

        def terminate(self) -> None:
            self.terminated = True

        def close(self) -> None:
            self.closed = True

    class SpawnedProcess:
        pid = 434343
        returncode = None
        stdin = None
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def __init__(self) -> None:
            self.waits = 0
            self.killed = False

        def wait(self, timeout=None):
            self.waits += 1
            self.returncode = -9
            return self.returncode

        def kill(self) -> None:
            self.killed = True

    process = SpawnedProcess()
    job = FakeJob() if os.name == "nt" else None
    killed_groups: list[tuple[int, int]] = []
    monkeypatch.setattr(
        "workflow_bench.process_control._spawn",
        lambda *_args, **_kwargs: (
            process,
            job,
            "windows-job" if os.name == "nt" else "posix-process-group",
        ),
    )
    monkeypatch.setattr(
        "workflow_bench.process_control.threading.Thread",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(KeyboardInterrupt()),
    )
    if os.name != "nt":
        monkeypatch.setattr(
            "workflow_bench.process_control.os.killpg",
            lambda pgid, sig: killed_groups.append((pgid, sig)),
        )

    with pytest.raises(KeyboardInterrupt):
        run_managed([PYTHON, "-c", "pass"], timeout=5)

    if job is not None:
        assert job.terminated
        assert job.closed
    else:
        assert killed_groups == [(process.pid, signal.SIGKILL)]
    assert process.waits == 1
    assert process.stdout.closed
    assert process.stderr.closed


@pytest.mark.skipif(os.name == "nt", reason="POSIX Popen registration path")
def test_interrupt_after_spawn_return_uses_internal_ownership_registration(monkeypatch) -> None:
    class SpawnedProcess:
        pid = 444444
        returncode = None
        stdin = None
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def __init__(self) -> None:
            self.waits = 0

        def wait(self, timeout=None):
            self.waits += 1
            self.returncode = -9
            return self.returncode

        def kill(self) -> None:
            self.returncode = -9

    process = SpawnedProcess()
    killed_groups: list[tuple[int, int]] = []
    real_spawn = process_control._spawn

    def interrupt_after_registered_spawn(*args, **kwargs):
        real_spawn(*args, **kwargs)
        raise KeyboardInterrupt

    monkeypatch.setattr(process_control.subprocess, "Popen", lambda *_args, **_kwargs: process)
    monkeypatch.setattr(process_control, "_spawn", interrupt_after_registered_spawn)
    monkeypatch.setattr(process_control.os, "killpg", lambda pgid, sig: killed_groups.append((pgid, sig)))

    with pytest.raises(KeyboardInterrupt):
        run_managed([PYTHON, "-c", "pass"], timeout=5)

    assert killed_groups == [(process.pid, signal.SIGKILL)]
    assert process.waits == 1
    assert process.stdout.closed
    assert process.stderr.closed


def test_post_wait_keyboard_interrupt_reaps_job_and_propagates(monkeypatch) -> None:
    class CompletedProcess:
        pid = 515151
        returncode = None
        stdin = None
        stdout = io.BytesIO()
        stderr = io.BytesIO()

        def __init__(self) -> None:
            self.waits = 0

        def wait(self, timeout=None):
            self.waits += 1
            self.returncode = 0 if self.waits == 1 else -9
            return self.returncode

        def kill(self) -> None:
            self.returncode = -9

    class InterruptingJob:
        def __init__(self) -> None:
            self.terminated = False
            self.closed = False

        def active_processes(self) -> int:
            raise KeyboardInterrupt

        def terminate(self) -> None:
            self.terminated = True

        def close(self) -> None:
            self.closed = True

    process = CompletedProcess()
    job = InterruptingJob()
    monkeypatch.setattr(
        "workflow_bench.process_control._spawn",
        lambda *_args, **_kwargs: (process, job, "windows-job"),
    )

    with pytest.raises(KeyboardInterrupt):
        run_managed([PYTHON, "-c", "pass"], timeout=5)

    assert job.terminated
    assert job.closed
    assert process.waits == 2


@pytest.mark.skipif(os.name != "nt", reason="native Windows Job Object canary")
def test_windows_job_kills_grandchild_before_delayed_write(tmp_path: Path) -> None:
    sentinel = tmp_path / "late-write"
    child = (
        "import subprocess,sys,time; "
        f"subprocess.Popen([sys.executable,'-c',\"import time,pathlib;time.sleep(1);pathlib.Path({str(sentinel)!r}).touch()\"]); "
        "time.sleep(10)"
    )

    result = run_managed([PYTHON, "-c", child], timeout=0.15, terminate_grace=0.1)
    time.sleep(1.1)

    assert result.state == "forced-kill"
    assert result.ownership == "windows-job"
    assert not sentinel.exists()


@pytest.mark.skipif(os.name != "nt", reason="native Windows Job Object canary")
def test_windows_normal_parent_with_grandchild_is_not_successful_evidence(tmp_path: Path) -> None:
    sentinel = tmp_path / "quiet-late-write"
    parent = (
        "import subprocess,sys; "
        f"subprocess.Popen([sys.executable,'-c',\"import time,pathlib;time.sleep(1);pathlib.Path({str(sentinel)!r}).touch()\"], "
        "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)"
    )

    result = run_managed([PYTHON, "-c", parent], timeout=5, terminate_grace=0.1)
    time.sleep(1.1)

    assert result.state == "forced-kill"
    assert result.forced_kill
    assert not result.ok
    assert not sentinel.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX process-group ownership canary")
def test_concurrent_cells_reap_only_their_own_process_tree(tmp_path: Path) -> None:
    """One cell timing out must not touch a sibling cell running beside it.

    `run_managed` reaps by process group. Cells only ever ran one at a time
    before, so nothing exercised what happens when a `killpg` fires while other
    owned trees are alive — a leaked or shared pgid would take the siblings
    down with it, and the sweep would read that as two more excluded runs.
    """
    survivor_sentinel = tmp_path / "survivor-finished"
    victim_sentinel = tmp_path / "victim-escaped"

    # Each cell spawns a descendant, like a sandboxed session does.
    survivor = """
import pathlib, subprocess, sys, time
child = subprocess.Popen([sys.executable, '-c', "import time; time.sleep(2)"])
time.sleep(1.0)
pathlib.Path(%r).write_text('finished')
child.wait()
print('survivor-done', flush=True)
""" % str(survivor_sentinel)
    victim = """
import pathlib, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
subprocess.Popen([
    sys.executable, '-c',
    "import signal,time,pathlib; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(1.5); pathlib.Path(%r).write_text('escaped')"
])
while True:
    time.sleep(0.01)
""" % str(victim_sentinel)

    def cell(source: str, timeout: float):
        return run_managed([PYTHON, "-c", source], timeout=timeout, terminate_grace=0.1)

    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [
            pool.submit(cell, survivor, 10.0),
            pool.submit(cell, victim, 0.2),
            pool.submit(cell, survivor, 10.0),
        ]
        first, doomed, second = (future.result() for future in futures)

    time.sleep(1.8)

    assert doomed.state == "forced-kill"
    assert not victim_sentinel.exists(), "the timed-out cell leaked a descendant"
    # The siblings were mid-flight when the killpg fired.
    assert first.ok and second.ok
    assert "survivor-done" in first.stdout_tail
    assert "survivor-done" in second.stdout_tail
    assert survivor_sentinel.exists()


def _run_with_linux_subreaper(
    ready_file: Path,
    child_script: str,
    *,
    timeout: float,
    terminate_grace: float,
    wait_for_ready: bool = False,
) -> dict[str, object]:
    """Run ``run_managed`` under a temporary subreaper holding any zombie descendant."""
    eval_root = Path(__file__).resolve().parents[1]
    # Execute in an isolated Python process so PR_SET_CHILD_SUBREAPER stays scoped.
    helper = f"""
import ctypes, json, os, sys, threading, time
from pathlib import Path
from types import SimpleNamespace
from workflow_bench import process_control
from workflow_bench.process_control import run_managed

libc = ctypes.CDLL("libc.so.6", use_errno=True)
PR_SET_CHILD_SUBREAPER = 36
if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "prctl(PR_SET_CHILD_SUBREAPER) failed")

extra_kwargs = dict()
if {wait_for_ready!r}:
    # Gate the timeout deadline on an explicit stdout handshake so runner startup latency cannot race setup.
    ready_event = threading.Event()
    never_cancel = threading.Event()
    clock_state = SimpleNamespace(ready_at=None)
    buf = bytearray()
    real_monotonic = time.monotonic
    started_at = real_monotonic()

    def gated_monotonic() -> float:
        ready_at = clock_state.ready_at
        if ready_at is not None and ready_event.is_set():
            return real_monotonic() - ready_at
        elapsed = real_monotonic() - started_at
        return elapsed if elapsed > 10.0 else 0.0

    def observe_stdout(chunk: bytes) -> None:
        buf.extend(chunk)
        if b"ready" in buf and clock_state.ready_at is None:
            clock_state.ready_at = real_monotonic()
            ready_event.set()

    process_control.time = SimpleNamespace(monotonic=gated_monotonic, sleep=time.sleep)
    extra_kwargs = dict(cancel_event=never_cancel, stdout_observer=observe_stdout)

try:
    result = run_managed(
        [sys.executable, "-c", {child_script!r}],
        timeout={timeout!r},
        terminate_grace={terminate_grace!r},
        **extra_kwargs,
    )
    gc_pid = int(Path({str(ready_file)!r}).read_text())
    stat_text = Path(f"/proc/{{gc_pid}}/stat").read_text()
    gc_state = stat_text[stat_text.rfind(")") + 1 :].split()[0]
    os.waitpid(gc_pid, 0)
    print(json.dumps(dict(
        state=result.state,
        returncode=result.returncode,
        timed_out=result.timed_out,
        forced_kill=result.forced_kill,
        ok=result.ok,
        gc_state=gc_state,
    )))
finally:
    libc.prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0)
"""
    env = dict(os.environ, PYTHONPATH=str(eval_root))
    proc = subprocess.run(
        [PYTHON, "-c", helper],
        cwd=eval_root,
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux procfs delayed-reaper check")
def test_delayed_reaper_zombie_only_group_exits_without_false_forced_kill(tmp_path: Path) -> None:
    """An already-exited descendant held waitable as a zombie must not trigger forced-kill."""
    ready_file = tmp_path / "zombie-pid"
    child_script = f"""
import os
from pathlib import Path
gc_pid = os.fork()
if gc_pid == 0:
    os._exit(0)
os.waitid(os.P_PID, gc_pid, os.WEXITED | os.WNOWAIT)
ready = Path({str(ready_file)!r})
staged = ready.with_suffix(".tmp")
staged.write_text(str(gc_pid))
staged.replace(ready)
os._exit(0)
"""
    payload = _run_with_linux_subreaper(ready_file, child_script, timeout=5, terminate_grace=0.1)
    assert payload["gc_state"] == "Z"
    assert payload["state"] == "exited"
    assert payload["returncode"] == 0
    assert payload["forced_kill"] is False
    assert payload["ok"] is True


@pytest.mark.skipif(sys.platform != "linux", reason="Linux procfs stopped-child check")
def test_timeout_zombie_only_descendant_keeps_cooperative_timeout_state(tmp_path: Path) -> None:
    """A zombie-only group remaining after SIGTERM grace must stay timeout, not forced-kill."""
    ready_file = tmp_path / "timeout-zombie-pid"
    child_script = f"""
import os, signal, time
from pathlib import Path
signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
gc_pid = os.fork()
if gc_pid == 0:
    os._exit(0)
os.waitid(os.P_PID, gc_pid, os.WEXITED | os.WNOWAIT)
ready = Path({str(ready_file)!r})
staged = ready.with_suffix(".tmp")
staged.write_text(str(gc_pid))
staged.replace(ready)
os.write(1, b"ready\\n")
while True:
    time.sleep(0.05)
"""
    payload = _run_with_linux_subreaper(
        ready_file,
        child_script,
        timeout=0.15,
        terminate_grace=0.1,
        wait_for_ready=True,
    )
    assert payload["gc_state"] == "Z"
    assert payload["state"] == "timeout"
    assert payload["timed_out"] is True
    assert payload["forced_kill"] is False


@pytest.mark.skipif(sys.platform != "linux", reason="Linux procfs live-stopped-child check")
def test_stopped_live_child_with_no_pipes_still_gets_sigkill(tmp_path: Path) -> None:
    """A stopped live descendant with closed stdio pipes must still trigger SIGKILL."""
    pid_file = tmp_path / "stopped-pid"
    child_script = f"""
import os, signal, subprocess, sys, time
from pathlib import Path
gc = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
os.kill(gc.pid, signal.SIGSTOP)
stat_path = Path(f"/proc/{{gc.pid}}/stat")
deadline = time.monotonic() + 5
while time.monotonic() < deadline:
    raw = stat_path.read_text()
    if raw[raw.rfind(")") + 1 :].split()[0] == "T":
        break
    time.sleep(0.01)
Path({str(pid_file)!r}).write_text(str(gc.pid))
"""
    result = run_managed([PYTHON, "-c", child_script], timeout=5, terminate_grace=0.1)
    assert result.state == "forced-kill"
    assert result.forced_kill is True
    assert not result.ok
    gc_pid = int(pid_file.read_text())
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        try:
            os.kill(gc_pid, 0)
            stat = Path(f"/proc/{gc_pid}/stat").read_text()
        except (ProcessLookupError, FileNotFoundError):
            break
        # A killed orphan stays a zombie until its adopter reaps it: it is dead too.
        parsed = process_control._parse_proc_stat(stat)
        if parsed is not None and parsed[0] == "Z":
            break
        time.sleep(0.01)
    else:
        os.kill(gc_pid, signal.SIGKILL)
        pytest.fail(f"stopped grandchild {gc_pid} survived SIGKILL containment")


def test_parse_proc_stat_handles_parens_and_spaces_in_comm() -> None:
    assert process_control._parse_proc_stat("42 (my ) proc) Z 1 42 42 0") == ("Z", 42)
    assert process_control._parse_proc_stat("42 (worker) T 1 99 42 0") == ("T", 99)
    assert process_control._parse_proc_stat("42 no-paren Z 1 42") is None
    assert process_control._parse_proc_stat("42 (short) Z 1") is None


def _fake_proc_member(proc_root: Path, pid: int, state: str, pgid: int) -> None:
    entry = proc_root / str(pid)
    (entry / "task" / str(pid)).mkdir(parents=True, exist_ok=True)
    stat = f"{pid} (p) {state} 1 {pgid} {pgid} 0\n"
    (entry / "stat").write_text(stat)
    (entry / "task" / str(pid) / "stat").write_text(stat)


@pytest.mark.parametrize(("successor_state", "expected"), [("S", True), ("Z", None)])
def test_group_liveness_sees_a_member_forked_while_proc_is_listed(
    tmp_path: Path, monkeypatch, successor_state: str, expected: bool | None
) -> None:
    """A member created after `/proc` was listed must not be read as "zombies only".

    The listing is a snapshot. Process 101 is alive when it is taken, forks 102
    and is a zombie by the time its stat is read; 102 is not in the listing. A
    live 102 makes the group live. A 102 that is itself a zombie by the next
    pass may have forked in turn, so the verdict is "uncertain", never False.
    """
    _fake_proc_member(tmp_path, 101, "S", 101)
    real_scandir = os.scandir
    listings = 0

    def scandir(path):
        nonlocal listings
        snapshot = list(real_scandir(path))
        if Path(path) == tmp_path:
            listings += 1
            if listings == 1:
                parent_stat = (tmp_path / "101" / "stat").read_text()
                assert process_control._parse_proc_stat(parent_stat) == ("S", 101)
                _fake_proc_member(tmp_path, 102, successor_state, 101)
                _fake_proc_member(tmp_path, 101, "Z", 101)
        return iter(snapshot)

    monkeypatch.setattr(process_control.os, "scandir", scandir)
    assert process_control._classify_proc_group_liveness(101, proc_root=tmp_path) is expected


def test_group_liveness_falls_back_conservatively_when_uncertain(tmp_path: Path, monkeypatch) -> None:
    # 1. All zombie members + zombie task -> False (safe, no SIGKILL)
    z_dir = tmp_path / "101"
    (z_dir / "task" / "101").mkdir(parents=True)
    (z_dir / "stat").write_text("101 (z) Z 1 101 101 0\n")
    (z_dir / "task" / "101" / "stat").write_text("101 (z) Z 1 101 101 0\n")
    assert process_control._classify_proc_group_liveness(101, proc_root=tmp_path) is False

    # 2. Zombie leader with a still-live thread -> True (requires SIGKILL)
    (z_dir / "task" / "102").mkdir(parents=True)
    (z_dir / "task" / "102" / "stat").write_text("102 (worker) S 1 101 101 0\n")
    assert process_control._classify_proc_group_liveness(101, proc_root=tmp_path) is True

    # 3. Missing /proc or empty matching group -> None (uncertain) -> conservative True
    assert process_control._classify_proc_group_liveness(101, proc_root=tmp_path / "missing") is None
    assert process_control._classify_proc_group_liveness(999, proc_root=tmp_path) is None

    # 4. Unreadable or malformed /proc entry -> None -> _group_has_live_members returns True
    monkeypatch.setattr(process_control, "_probe_group", lambda _pgid: "exists")
    monkeypatch.setattr(process_control.sys, "platform", "linux")
    monkeypatch.setattr(process_control, "_classify_proc_group_liveness", lambda _pgid: None)
    assert process_control._group_has_live_members(101) is True

    # 5. Non-Linux POSIX platform keeps conservative True
    monkeypatch.setattr(process_control.sys, "platform", "darwin")
    assert process_control._group_has_live_members(101) is True

    # 6. killpg(..., 0) PermissionError stays conservative even on Linux
    monkeypatch.setattr(process_control.sys, "platform", "linux")
    monkeypatch.setattr(process_control, "_probe_group", lambda _pgid: "uncertain")
    assert process_control._group_has_live_members(101) is True

    # 7. Group vanished during inconclusive scan -> False
    probes = iter(["exists", "gone"])
    monkeypatch.setattr(process_control, "_probe_group", lambda _pgid: next(probes))
    monkeypatch.setattr(process_control, "_classify_proc_group_liveness", lambda _pgid: None)
    assert process_control._group_has_live_members(101) is False
