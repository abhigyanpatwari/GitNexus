import json
import subprocess
from unittest.mock import Mock

import pytest

from run_eval import _extract_submission, _update_preds, run_configuration


def test_saved_submission_is_an_applicable_patch(tmp_path):
    (tmp_path / "example.txt").write_bytes(b"old\n")
    patch = (
        "diff --git a/example.txt b/example.txt\n"
        "--- a/example.txt\n"
        "+++ b/example.txt\n"
        "@@ -1 +1 @@\n"
        "-old\n"
        "+new  \n"
    )
    env = Mock()
    env.execute.return_value = {"returncode": 0, "output": patch}

    submission = _extract_submission(env, {}, "run")
    preds = tmp_path / "preds.json"
    _update_preds(preds, "instance", "model", {"submission": submission})
    saved = json.loads(preds.read_text())["instance"]["model_patch"]

    assert saved == patch
    subprocess.run(["git", "apply", "--check", "-"], cwd=tmp_path, input=saved.encode(), check=True)


@pytest.mark.parametrize("returncode", [128, -1])
def test_failed_diff_uses_agent_submission_instead_of_diagnostic(returncode):
    env = Mock()
    env.execute.return_value = {"returncode": returncode, "output": "fatal: not a git repository"}
    assert _extract_submission(env, {"submission": "fallback"}, "run") == "fallback"
    assert _extract_submission(env, {}, "run") == ""


def test_clean_worktree_does_not_fall_back_to_agent_submission():
    env = Mock()
    env.execute.return_value = {"returncode": 0, "output": ""}
    assert _extract_submission(env, {"submission": "fallback"}, "run") == ""


def test_empty_selection_saves_summary_as_a_file(tmp_path):
    assert run_configuration("deepseek-chat", "baseline", [], tmp_path) == []

    summary = tmp_path / "deepseek-chat_baseline" / "summary.json"
    assert summary.is_file()
    assert json.loads(summary.read_text())["total_instances"] == 0
