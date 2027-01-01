import json
from unittest.mock import Mock

import pytest
from typer.testing import CliRunner

import run_eval


@pytest.mark.parametrize(
    ("options", "expected"),
    [
        (["--models", "first,second"], ["first", "second"]),
        (["-m", "first", "-m", "second"], ["first", "second"]),
        (["-m", "first, second", "--models", "third"], ["first", "second", "third"]),
        ([], run_eval.AVAILABLE_MODELS),
    ],
)
def test_matrix_uses_selected_models_for_runs_and_summary(tmp_path, monkeypatch, options, expected):
    monkeypatch.setattr(run_eval, "load_instances", Mock(return_value=[]))
    run = Mock(return_value=[])
    monkeypatch.setattr(run_eval, "run_configuration", run)

    modes = ["native", "baseline"]
    result = CliRunner().invoke(
        run_eval.app, ["matrix", *options, "--modes", "native", "--modes", "baseline", "-o", str(tmp_path)]
    )

    assert result.exit_code == 0, result.output
    pairs = [(model, mode) for model in expected for mode in modes]
    assert [call.args[:2] for call in run.call_args_list] == pairs
    summary = json.loads((tmp_path / "matrix_summary.json").read_text())
    assert summary["models"] == expected
    assert summary["modes"] == modes
    assert list(summary["runs"]) == [f"{model}_{mode}" for model, mode in pairs]


@pytest.mark.parametrize("redo", [False, True])
def test_matrix_runs_each_selected_pair_once(tmp_path, monkeypatch, redo):
    monkeypatch.setattr(run_eval, "load_instances", Mock(return_value=[{"instance_id": "one"}]))
    run = Mock(side_effect=[[{"cost": 2}], [{"cost": 3}], [], [], [], []])
    monkeypatch.setattr(run_eval, "run_configuration", run)
    options = ["-m", "second, first", "-m", "second", "--modes", "native", "--modes", "native"]
    if redo:
        options.append("--redo")

    result = CliRunner().invoke(run_eval.app, ["matrix", *options, "-o", str(tmp_path)])

    assert result.exit_code == 0, result.output
    assert [call.args[:2] for call in run.call_args_list] == [("second", "native"), ("first", "native")]
    assert all(call.args[5] is redo for call in run.call_args_list)
    summary = json.loads((tmp_path / "matrix_summary.json").read_text())
    assert summary["models"] == ["second", "first"]
    assert summary["modes"] == ["native"]
    assert summary["runs"]["second_native"]["total"] == 1
    assert summary["runs"]["second_native"]["cost"] == 2
    assert summary["runs"]["first_native"]["total"] == 1
    assert summary["runs"]["first_native"]["cost"] == 3


@pytest.mark.parametrize("models", [",first", "first, ", "first,,second"])
def test_matrix_rejects_empty_model_names_before_loading_data(monkeypatch, models):
    load = Mock(side_effect=AssertionError("unexpected dataset load"))
    monkeypatch.setattr(run_eval, "load_instances", load)

    result = CliRunner().invoke(run_eval.app, ["matrix", "--models", models])

    assert result.exit_code == 2
    assert "empty model name" in result.output.lower()
    load.assert_not_called()
