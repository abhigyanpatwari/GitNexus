import json
from unittest.mock import Mock

from rich.console import Console

import run_eval


def test_saved_and_displayed_completion_counts_agree(tmp_path, monkeypatch):
    instances = [{"instance_id": name, "problem_statement": "example"} for name in ("failed", "empty", "submitted")]
    monkeypatch.setattr(run_eval, "build_config", Mock(return_value={}))
    models = Mock(side_effect=[RuntimeError("setup failed"), Mock(), Mock()])
    monkeypatch.setattr(run_eval, "_build_model", models)
    env = Mock()
    env.execute.side_effect = [{"returncode": 0, "output": ""}, {"returncode": 0, "output": "patch\n"}]
    monkeypatch.setattr(run_eval, "_build_environment", Mock(return_value=env))
    agent = Mock(cost=0, n_calls=1)
    agent.run.return_value = {"exit_status": "Submitted"}
    agent.gitnexus_metrics.to_dict.return_value = {}
    monkeypatch.setattr(run_eval, "_build_agent", Mock(return_value=agent))

    results = run_eval.run_configuration("demo", "native", instances, tmp_path)
    summary = json.loads((tmp_path / "demo_native" / "summary.json").read_text())

    assert summary["total_instances"] == 3
    assert summary["completed"] == 1
    assert summary["results"][0]["error_type"] == "RuntimeError"
    assert [r["submission"] for r in results] == ["", "", "patch\n"]

    monkeypatch.setattr(run_eval, "console", Console(width=120, color_system=None))
    with run_eval.console.capture() as output:
        run_eval._print_summary(results, "demo", "native")
        run_eval._print_matrix_summary({"demo_native": results})
    assert output.get().count("1/3") == 2
