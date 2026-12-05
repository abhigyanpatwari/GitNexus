"""Exercise the native controller, real model CLI, both OCI toolsets and hidden grading."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from workflow_bench import proposal_evaluation as evaluator, release_report
from workflow_bench.mock_provider import MockProvider, Reply
from workflow_bench.oracle_assets import ORACLE_ROOT, capture_task_oracle
from workflow_bench.oci_worker import run_worker
from workflow_bench.task_assets import TaskAssetCache


native = pytest.mark.skipif(
    os.environ.get("GITNEXUS_REQUIRE_PROPOSAL_CANARY") != "1",
    reason="the native Linux matrix provisions local Docker Engine",
)


def test_live_cost_dispatch_uses_the_trusted_harness_and_scopes_the_model_key():
    workflow = yaml.safe_load(
        (Path(__file__).resolve().parents[2] / ".github/workflows/proposal-evaluation.yml").read_text()
    )
    assert set(workflow[True]) == {"workflow_dispatch"}
    choices = workflow[True]["workflow_dispatch"]["inputs"]
    assert choices["ubuntu"]["options"] == ["ubuntu-24.04", "ubuntu-26.04"]
    measure = workflow["jobs"]["measure"]
    assert "github.ref == 'refs/heads/main'" in measure["if"] and measure["environment"] == "gitnexus-evolution"
    keyed = [s for s in measure["steps"] if "GITNEXUS_BENCH_ANTHROPIC_API_KEY" in s.get("env", {})]
    assert len(keyed) == 1 and "workflow_bench.proposal_evaluation" in keyed[0]["run"]
    assert '--max-budget-usd "$SESSION_BUDGET"' in keyed[0]["run"]


@pytest.mark.parametrize(("cost", "expected"), [(0.012, "grading-infrastructure"), (None, "usage-missing")])
def test_unusable_measurement_preserves_model_usage_and_stops_the_sweep(monkeypatch, tmp_path, cost, expected):
    source = evaluator.Source(tmp_path, tmp_path, [])
    task = {"id": "sample", "prompt": "Inspect this fixture.", "ref": "a" * 40}
    prepared = evaluator.PreparedTask(
        task, tmp_path, source, SimpleNamespace(digest="d"), SimpleNamespace(dependency_binding={})
    )
    client = evaluator.ModelClient(Path("claude"), "claude-sonnet-4-6", "high", "fixture")
    monkeypatch.setattr(
        evaluator, "propose", lambda *_a, **_kw: dict(ok=True, cost_usd=cost, input_tokens=14, error_kind=None)
    )

    def unavailable(*_args, **_kwargs):
        assert cost is not None
        raise evaluator.SandboxError("the worker did not start")

    monkeypatch.setattr(evaluator, "grade", unavailable)
    row = evaluator._measure(
        prepared,
        arm="baseline",
        run=0,
        client=client,
        out=tmp_path,
        parent=tmp_path,
        metadata={"runtime_sha": "a" * 40, "harness_sha": "b" * 40, "usage_source": "fixture"},
        version=release_report.PROPOSAL_CLIENT,
    )
    assert not row["ok"] and not row["resolved"] and row["error_kind"] == expected
    assert row["cost_usd"] == cost and row["input_tokens"] == 14


def test_probe_servers_classifies_sandbox_error_causes(monkeypatch, tmp_path):
    import json
    import urllib.request

    source = evaluator.Source(tmp_path, tmp_path, [])
    client = evaluator.ModelClient(Path("claude"), "claude-sonnet-4-6", "high", "fixture")

    def make_fake_propose(
        *,
        ok=True,
        write_patch=True,
        patch_bytes=b"offline probe",
        list_repos_target="benchmark-target",
        tools=None,
        tool_results=None,
        error_detail=None,
    ):
        def _fake_propose(prompt, *, source, graph_repo, runtime, proposal, client, augmented, out, label):
            if tools is None:
                declared_tools = [{"name": f"mcp__checkout__{name}"} for name in evaluator.TOOLS]
                if augmented:
                    declared_tools.append({"name": "mcp__gitnexus__list_repos"})
            else:
                declared_tools = tools

            if tool_results is None:
                results_blocks = [{"type": "tool_result", "tool_use_id": "toolu_mock_0", "content": "submitted"}]
                if augmented:
                    results_blocks.append(
                        {"type": "tool_result", "tool_use_id": "toolu_mock_1", "content": list_repos_target}
                    )
            else:
                results_blocks = tool_results

            req = urllib.request.Request(
                f"{client.base_url}/v1/messages",
                data=json.dumps({
                    "tools": declared_tools,
                    "messages": [{"role": "user", "content": results_blocks}],
                }).encode("utf-8"),
                headers={"content-type": "application/json"},
            )
            urllib.request.urlopen(req)

            if write_patch:
                (proposal / "change.patch").write_bytes(patch_bytes)

            return {"ok": ok, "error_kind": "session-error" if not ok else None, "error_detail": error_detail}

        return _fake_propose

    # Success case passes cleanly across both unaugmented and augmented passes
    monkeypatch.setattr(evaluator, "propose", make_fake_propose())
    evaluator._probe_servers(source, client, tmp_path)

    # Issue #4046: 2/2 tool results succeed, but list_repos output lacks 'benchmark-target'
    monkeypatch.setattr(evaluator, "propose", make_fake_propose(list_repos_target="unexpected-output"))
    with pytest.raises(evaluator.SandboxError, match="list_repos did not report the benchmark-target repository"):
        evaluator._probe_servers(source, client, tmp_path)

    # Patch missing
    monkeypatch.setattr(evaluator, "propose", make_fake_propose(write_patch=False))
    with pytest.raises(evaluator.SandboxError, match="submit_patch did not write change.patch"):
        evaluator._probe_servers(source, client, tmp_path)

    # Patch content mismatch
    monkeypatch.setattr(evaluator, "propose", make_fake_propose(patch_bytes=b"unexpected patch content"))
    with pytest.raises(evaluator.SandboxError, match="change.patch does not hold the submitted probe patch"):
        evaluator._probe_servers(source, client, tmp_path)

    # Session failure with exit code and diagnostics
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(ok=False, error_detail={"returncode": 137, "stderr_tail": "out of memory"}),
    )
    with pytest.raises(evaluator.SandboxError, match=r"the CLI session failed: exit code 137 \(out of memory\)"):
        evaluator._probe_servers(source, client, tmp_path)

    # Session failure falling back to stdout_tail when stderr_tail is empty
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(ok=False, error_detail={"returncode": 1, "stderr_tail": "", "stdout_tail": "permission_denied"}),
    )
    with pytest.raises(evaluator.SandboxError, match=r"the CLI session failed: exit code 1 \(permission_denied\)"):
        evaluator._probe_servers(source, client, tmp_path)

    # Exit-0 application error prefers subtype/diagnostics over misleading 'exit code 0'
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(
            ok=False,
            error_detail={"returncode": 0, "subtype": "is_error", "stdout_tail": "invalid tool use"},
        ),
    )
    with pytest.raises(evaluator.SandboxError, match=r"the CLI session failed: is_error \(invalid tool use\)"):
        evaluator._probe_servers(source, client, tmp_path)

    # The result subtype is session output too: an echoed key is redacted from it
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(
            ok=False,
            error_detail={"returncode": 0, "subtype": f"error_{client.api_key}_sk-ant-secret12345"},
        ),
    )
    with pytest.raises(
        evaluator.SandboxError, match=r"the CLI session failed: error_\[REDACTED\]_\[REDACTED\]"
    ) as caught:
        evaluator._probe_servers(source, client, tmp_path)
    assert client.api_key not in str(caught.value) and "secret12345" not in str(caught.value)

    # Process timeout prefers process_state and detail even with a termination return code
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(
            ok=False,
            error_detail={"returncode": -15, "process_state": "timeout", "process_detail": "timed out after 120s"},
        ),
    )
    with pytest.raises(evaluator.SandboxError, match=r"the CLI session failed: timeout \(timed out after 120s\)"):
        evaluator._probe_servers(source, client, tmp_path)

    # API tokens and secrets in stderr_tail are redacted from preflight errors
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(
            ok=False,
            error_detail={"returncode": 1, "stderr_tail": f"error using key {client.api_key} and sk-ant-secret12345"},
        ),
    )
    with pytest.raises(
        evaluator.SandboxError,
        match=r"the CLI session failed: exit code 1 \(error using key \[REDACTED\] and \[REDACTED\]\)",
    ):
        evaluator._probe_servers(source, client, tmp_path)

    # Actual tool result count mismatch
    monkeypatch.setattr(evaluator, "propose", make_fake_propose(tool_results=[]))
    with pytest.raises(evaluator.SandboxError, match=r"not every probe tool call returned a successful tool result"):
        evaluator._probe_servers(source, client, tmp_path)

    # Missing required tools
    monkeypatch.setattr(evaluator, "propose", make_fake_propose(tools=[]))
    with pytest.raises(evaluator.SandboxError, match="required tools missing from the model request"):
        evaluator._probe_servers(source, client, tmp_path)

    # Declared unpermitted tool
    monkeypatch.setattr(
        evaluator,
        "propose",
        make_fake_propose(
            tools=[{"name": f"mcp__checkout__{name}"} for name in evaluator.TOOLS]
            + [{"name": "mcp__forbidden__exec"}]
        ),
    )
    with pytest.raises(evaluator.SandboxError, match="tools outside the permitted set were offered"):
        evaluator._probe_servers(source, client, tmp_path)


@native
def test_offline_worker_credentials_namespaces_and_readonly_checkout(tmp_path, monkeypatch):
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    (checkout / "source").write_text("ordinary task source")
    host_file = tmp_path / "controller-only"
    host_file.write_text("private fixture")
    monkeypatch.setenv("GNX_CONTROLLER_TEST", "private fixture")
    script = """
import errno, json, os, pathlib, sys
from pathlib import Path
status = dict(line.split(':',1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
try:
    Path('/workspace/source').write_text('wrong')
except OSError as exc:
    assert exc.errno == errno.EROFS
else:
    raise AssertionError('read-only checkout was writable')
assert Path('/workspace/source').read_text() == 'ordinary task source'
assert 'GNX_CONTROLLER_TEST' not in os.environ and not Path(sys.argv[1]).exists()
assert not Path('/var/run/docker.sock').exists()
assert os.getuid() != 0 and int(status['CapEff'],16) == 0
assert int(status['NoNewPrivs']) == 1 and int(status['Seccomp']) == 2
assert Path('/proc/self/attr/current').read_text().strip() == 'docker-default (enforce)'
assert os.listdir('/sys/class/net') == ['lo']
print(json.dumps([os.readlink('/proc/self/ns/'+name) for name in ('pid','mnt','net')]))
"""
    result = run_worker(
        ["/usr/bin/python3", "-c", script, str(host_file)], checkout=checkout, readonly=True, timeout=90
    )
    assert all(
        child != os.readlink("/proc/self/ns/" + name)
        for child, name in zip(json.loads(result.stdout_tail), ("pid", "mnt", "net"), strict=True)
    )


@native
def test_offline_worker_exits_when_the_controller_dies(tmp_path):
    child = "from pathlib import Path; import time; Path('ready').touch(); time.sleep(3); Path('late').touch()"
    driver = (
        "from pathlib import Path; import sys; from workflow_bench.oci_worker import run_worker; "
        "run_worker(['/usr/bin/python3','-c',sys.argv[2]],checkout=Path(sys.argv[1]),readonly=False,timeout=60)"
    )
    process = subprocess.Popen([sys.executable, "-c", driver, str(tmp_path), child])
    try:
        deadline = time.monotonic() + 60
        while not (tmp_path / "ready").exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        assert (tmp_path / "ready").exists()
    finally:
        process.kill()
        process.wait(timeout=5)
    time.sleep(3.2)
    assert not (tmp_path / "late").exists()


@native
def test_all_pinned_proposal_graders(tmp_path):
    repo = Path(os.environ["GITNEXUS_ORACLE_TASK_DEPENDENCIES"])
    tasks, _, pins = release_report.suite_binding()
    sha = release_report.pinned_task_sha(tasks)
    assert release_report._git_sha(repo) == sha
    assert {task["id"] for task in tasks} == set(evaluator.REFERENCES)
    for task in tasks:
        task["repo"] = str(repo)
    runtime = Path(os.environ.get("GITNEXUS_CANARY_RUNTIME_ROOT", Path(__file__).resolve().parents[2]))
    client = evaluator.ModelClient(Path(os.environ["CLAUDE_CANARY_BIN"]), "claude-sonnet-4-6", "high", "offline-only")
    with TaskAssetCache(tmp_path / "assets") as cache:
        prepared = evaluator._prepare_tasks(
            tasks,
            {"tasks": pins},
            evaluator.trusted_gitnexus_runtime_mounts(root=runtime),
            client,
            tmp_path,
            cache,
            ORACLE_ROOT,
            ORACLE_ROOT / "reference",
        )
    assert [item.task["id"] for item in prepared] == [task["id"] for task in tasks]


@native
def test_native_paired_proposal_cost_and_grading(tmp_path):
    repo = tmp_path / "candidate"
    (repo / "src").mkdir(parents=True)
    before = "export const total = (a, b) => a - b;"
    (repo / "src/sum.mjs").write_text(before + "\n")
    for command in (
        ["init", "-q"],
        ["add", "."],
        ["-c", "user.name=Test", "-c", "user.email=ci@example.test", "commit", "-qm", "fixture"],
    ):
        subprocess.run(["git", "-C", str(repo), *command], check=True, capture_output=True)
    sha = release_report._git_sha(repo)
    oracles = tmp_path / "hidden"
    reference = oracles / "reference"
    reference.mkdir(parents=True)
    (oracles / "sum.mjs").write_text(
        "import assert from 'node:assert/strict'; import {total} from '../src/sum.mjs'; assert.equal(total(1,2),3);"
    )

    def patch(op):
        return (
            "diff --git a/src/sum.mjs b/src/sum.mjs\n--- a/src/sum.mjs\n+++ b/src/sum.mjs\n"
            "@@ -1 +1 @@\n-" + before + "\n+" + before.replace("a - b", f"a {op} b") + "\n"
        )

    (reference / "sum.patch").write_text(patch("+"))
    task = {
        "id": "sum",
        "class": "bug-fix",
        "repo": str(repo),
        "ref": sha,
        "prompt": "Fix the total function.",
        "verify": "node --check src/sum.mjs",
        "oracle": {
            "command": 'node "$GITNEXUS_BENCH_ORACLE_ROOT/sum.mjs"',
            "files": [{"source": "sum.mjs", "target": "sum.mjs"}],
        },
    }
    model = "claude-sonnet-4-6"
    meta = {
        "runtime_sha": sha,
        "harness_sha": sha,
        "task_set_digest": "1" * 64,
        "model": model,
        "effort": "high",
        "runs": 3,
        "tasks": {"sum": {"sha": sha, "oracle_digest": capture_task_oracle(task, root=oracles).digest}},
    }
    observed = {False: 0, True: 0}
    tool_results = []

    class Scripted(MockProvider):
        def next_reply(self):
            body = self.requests[-1].body
            names = {tool["name"] for tool in body.get("tools", [])}
            augmented = "mcp__gitnexus__list_repos" in names
            results = [
                b
                for msg in body["messages"]
                if isinstance(msg.get("content"), list)
                for b in msg["content"]
                if b["type"] == "tool_result"
            ]
            if not results:
                observed[augmented] += 1
                op = "*" if augmented and observed[True] == 3 else "+"
                return Reply(
                    tools=[
                        {"name": "mcp__checkout__read_file", "input": {"path": "src/sum.mjs", "start": 1}},
                        {"name": "mcp__checkout__submit_patch", "input": {"patch": patch(op)}},
                        *([{"name": "mcp__gitnexus__list_repos", "input": {}}] if augmented else []),
                    ]
                )
            tool_results.append((augmented, names, {r["tool_use_id"]: r for r in results}))
            return Reply(text="Finished.")

    out = tmp_path / "out"
    runtime = Path(os.environ.get("GITNEXUS_CANARY_RUNTIME_ROOT", Path(__file__).resolve().parents[2]))
    with Scripted() as provider:
        client = evaluator.ModelClient(
            Path(os.environ["CLAUDE_CANARY_BIN"]), model, "high", "offline-fixture", provider.base_url, timeout=150
        )
        report = evaluator.evaluate([task], meta, runtime_root=runtime, client=client, out=out, oracle_root=oracles)
        assert report["complete"], (
            report["problems"],
            [(row["arm"], row["run"], row["error_kind"]) for row in report["per_run"] if not row["ok"]],
        )
        assert len(provider.requests) == 12
    assert observed == {False: 3, True: 3}
    assert len(tool_results) == 6
    for augmented, names, results in tool_results:
        assert names == {f"mcp__checkout__{name}" for name in evaluator.TOOLS} | (
            names.intersection(evaluator.GITNEXUS_READ_ONLY_TOOLS) if augmented else set()
        )
        assert not any(r.get("is_error") for r in results.values())
        assert before in str(results["toolu_mock_0"]["content"])
        assert "Patch submitted" in str(results["toolu_mock_1"]["content"])
        if augmented:
            assert "benchmark-target" in str(results["toolu_mock_2"]["content"])
    assert report["schema"] == release_report.PROPOSAL_SCHEMA
    assert report["arms"]["baseline_nomcp"]["solved"] == 3 and report["arms"]["baseline"]["solved"] == 2
    for row in report["per_run"]:
        assert row["input_tokens"] == 22 and row["output_tokens"] == 14 and row["cost_usd"] == pytest.approx(0.000276)
    assert json.loads((out / "proposal-evaluation.json").read_text()) == report
    # Historical release comparisons must reject a different measured toolset.
    with pytest.raises(ValueError, match="unsupported"):
        release_report.validate_report(report, runtime_sha=sha, task_set_digest=meta["task_set_digest"])


class _FakeProvider:
    """A provider whose recorded requests show a clean two-of-two tool round trip."""

    base_url = "http://127.0.0.1:1"

    def __init__(self, replies):
        tools = [{"name": f"mcp__checkout__{name}"} for name in evaluator.TOOLS]
        results = [
            {"type": "tool_result", "tool_use_id": f"toolu_mock_{i}", "content": "benchmark-target"} for i in range(1)
        ]
        self.requests = [
            SimpleNamespace(body={"tools": tools}),
            SimpleNamespace(body={"messages": [{"role": "user", "content": results}]}),
        ]

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


@pytest.mark.parametrize(
    ("ok", "patch_bytes", "expected"),
    [
        (False, b"offline probe", r"the CLI session failed \(session-error\)"),
        (True, b"something else", "change.patch does not hold the submitted probe patch"),
        (True, None, "submit_patch did not write change.patch"),
    ],
)
def test_preflight_failure_names_the_predicate_that_rejected_the_probe(
    monkeypatch, tmp_path, ok, patch_bytes, expected
):
    """The tally can read 1/1 (2/2 when augmented) while another predicate rejects the probe; the message must say which."""

    def fake_propose(*_args, proposal, **_kwargs):
        if patch_bytes is not None:
            (proposal / "change.patch").write_bytes(patch_bytes)
        return {"ok": ok, "error_kind": None if ok else "session-error"}

    monkeypatch.setattr(evaluator, "propose", fake_propose)
    monkeypatch.setattr(evaluator, "MockProvider", _FakeProvider)
    # The fake request lists exactly the checkout tools, so the first (unaugmented) arm is the one probed.
    source = evaluator.Source(tmp_path, tmp_path, [])
    client = evaluator.ModelClient(Path("claude"), "claude-sonnet-4-6", "high", "fixture")
    with pytest.raises(evaluator.SandboxError, match=expected) as caught:
        evaluator._probe_servers(source, client, tmp_path)
    message = str(caught.value)
    assert "without GitNexus" in message and "(1/1 successful tool results)" in message
