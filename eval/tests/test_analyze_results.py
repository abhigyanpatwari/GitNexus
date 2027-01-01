import csv
import io
import json
from unittest.mock import Mock

import pytest
from rich.console import Console
from typer import unstyle
from typer.testing import CliRunner

from analysis import analyze_results


def tool_metrics(count):
    return {
        "tool_calls": {"query": count},
        "total_tool_calls": count,
        "augmentation_calls": count + 1,
        "augmentation_hits": count,
    }


def trajectory(cost, calls, tools):
    return {
        "info": {
            "model_stats": {"instance_cost": cost, "api_calls": calls},
            "gitnexus": {"metrics": tool_metrics(tools)},
        }
    }


def test_summary_and_usage_count_each_measured_instance_once(monkeypatch):
    run = {
        "preds": {key: {"model_patch": ""} for key in ("both", "summary-only", "trajectory-only")},
        "summary": {
            "results": [
                {"instance_id": "both", "cost": 1.25, "n_calls": 3, "gitnexus_metrics": tool_metrics(2)},
                {"instance_id": "summary-only", "cost": 2.50, "n_calls": 7, "gitnexus_metrics": tool_metrics(4)},
            ]
        },
        "trajectories": {"both": trajectory(1.25, 3, 2), "trajectory-only": trajectory(0.25, 1, 1)},
    }
    output = Mock()
    monkeypatch.setattr(analyze_results.console, "print", output)
    monkeypatch.setattr(analyze_results, "load_run_results", lambda _: {"demo_mcp": run})
    analyze_results.gitnexus_usage(".")
    table = output.call_args.args[0]
    counts = {column.header: list(column.cells) for column in table.columns}
    assert counts["query"] == counts["Total"] == counts["Augment Hits"] == ["7"]

    metrics = analyze_results.compute_metrics(run)
    assert metrics["total_cost"] == 4.0
    assert metrics["total_api_calls"] == 11
    assert metrics["total_gn_tool_calls"] == metrics["total_augment_hits"] == 7
    assert metrics["total_augment_calls"] == 10
    assert metrics["avg_gn_tool_calls"] == 7 / 3


def test_partial_trajectory_uses_summary_only_for_missing_measurements():
    run = {
        "summary": {"results": [{"instance_id": "one", "cost": 5, "n_calls": 3, "gitnexus_metrics": tool_metrics(2)}]},
        "trajectories": {"one": {"info": {"model_stats": {"instance_cost": 0}}}},
    }
    metrics = analyze_results.compute_metrics(run)
    assert metrics["total_cost"] == 0
    assert metrics["total_api_calls"] == 3
    assert metrics["total_gn_tool_calls"] == 2


@pytest.mark.parametrize(
    ("options", "heading"),
    [([], "Evaluation Results"), (["--format", "table"], "Evaluation Results"), (["--format", "markdown"], "| Run |")],
)
def test_summary_human_readable_formats(tmp_path, options, heading):
    run = tmp_path / "demo_baseline"
    run.mkdir()
    (run / "preds.json").write_text(json.dumps({"one": {}}))

    result = CliRunner().invoke(analyze_results.app, ["summary", str(tmp_path), *options])

    assert result.exit_code == 0, result.output
    assert heading in result.stdout


def test_invalid_summary_format_fails_before_loading_or_evaluating(tmp_path, monkeypatch):
    load = Mock(return_value={"demo_baseline": {"preds": {"one": {}}}})
    evaluate = Mock(return_value={})
    monkeypatch.setattr(analyze_results, "load_run_results", load)
    monkeypatch.setattr(analyze_results, "run_swebench_evaluation", evaluate)

    result = CliRunner().invoke(analyze_results.app, ["summary", str(tmp_path), "--format", "jsno", "--swebench-eval"])

    assert result.exit_code == 2
    output = unstyle(result.output)
    for expected in ("--format", "jsno", "table", "markdown", "json", "csv"):
        assert expected in output
    load.assert_not_called()
    evaluate.assert_not_called()


@pytest.mark.parametrize("output_format", ["json", "csv"])
def test_summary_stdout_is_parseable_when_redirected(tmp_path, output_format):
    model = "demo,[bold]model"
    run = tmp_path / f"{model}_baseline"
    run.mkdir()
    (run / "preds.json").write_text(json.dumps({"case": {"model_patch": "example"}}))

    result = CliRunner().invoke(analyze_results.app, ["summary", str(tmp_path), "--format", output_format])

    assert result.exit_code == 0, result.output
    if output_format == "json":
        metrics = json.loads(result.stdout)[run.name]
        assert metrics["model"] == model
        assert metrics["n_with_patch"] == 1
    else:
        (row,) = csv.DictReader(io.StringIO(result.stdout))
        assert None not in row
        assert row["run_id"] == run.name
        assert row["model"] == model
        assert row["patch_rate"] == "1.0000"
        assert row["avg_api_calls"] == "0.0"


def test_empty_summary_still_emits_valid_exports(tmp_path):
    runner = CliRunner()
    args = ["summary", str(tmp_path), "--format"]
    as_json = runner.invoke(analyze_results.app, [*args, "json"])
    as_csv = runner.invoke(analyze_results.app, [*args, "csv"])

    assert as_json.exit_code == as_csv.exit_code == 0
    assert json.loads(as_json.stdout) == {}
    (header,) = csv.reader(io.StringIO(as_csv.stdout))
    assert header[:3] == ["run_id", "model", "mode"]


@pytest.mark.parametrize(
    "baseline, native, expected",
    [
        ([(0.0008, 1), (0, 0)], [(0.0016, 2), (0, 0)], "cost +100.0%, calls +100.0%"),
        ([(0.0008, 1), (0, 0)], [(0.0004, 0), (0, 0)], "cost -50.0%, calls -100.0%"),
        ([(0, 4), (0, 0)], [(1, 2), (0, 0)], "cost n/a, calls -50.0%"),
        ([(1, 0), (0, 0)], [(2, 1), (0, 0)], "cost +100.0%, calls n/a"),
        pytest.param(
            [(0.0008, 1), (0, 0)],
            [(0.0008, 1)],
            "cost +100.0%, calls +100.0%",
            id="equal-totals-different-averages",
        ),
    ],
)
def test_compare_modes_uses_actual_baseline_averages(tmp_path, monkeypatch, baseline, native, expected):
    monkeypatch.setattr(analyze_results, "console", Console(width=120, color_system=None))
    for mode, measurements in [("baseline", baseline), ("native", native)]:
        run = tmp_path / f"demo_{mode}"
        run.mkdir()
        results = [
            {"instance_id": str(i), "cost": cost, "n_calls": calls}
            for i, (cost, calls) in enumerate(measurements)
        ]
        preds = {result["instance_id"]: {} for result in results}
        (run / "preds.json").write_text(json.dumps(preds))
        (run / "summary.json").write_text(json.dumps({"results": results}))

    result = CliRunner().invoke(analyze_results.app, ["compare-modes", str(tmp_path), "-m", "demo"])

    assert result.exit_code == 0, result.output
    assert f"native vs baseline: {expected}" in result.stdout


def test_custom_modes_keep_their_recorded_identity_in_summary_and_comparison(tmp_path, monkeypatch):
    monkeypatch.setattr(analyze_results, "console", Console(width=120, color_system=None))
    for mode in ("baseline", "custom", "custom_native"):
        run = tmp_path / f"demo_{mode}"
        run.mkdir()
        (run / "summary.json").write_text(json.dumps({"model": "demo", "mode": mode, "results": []}))

    runner = CliRunner()
    summary = runner.invoke(analyze_results.app, ["summary", str(tmp_path), "--format", "json"])
    assert summary.exit_code == 0, summary.output
    rows = json.loads(summary.stdout)
    for mode in ("baseline", "custom", "custom_native"):
        assert rows[f"demo_{mode}"]["model"] == "demo"
        assert rows[f"demo_{mode}"]["mode"] == mode

    comparison = runner.invoke(analyze_results.app, ["compare-modes", str(tmp_path), "-m", "demo"])
    assert comparison.exit_code == 0, comparison.output
    assert "custom vs baseline:" in comparison.stdout
    assert "custom_native vs baseline:" in comparison.stdout


@pytest.mark.parametrize("metadata", [{"model": "other"}, {"mode": "extra"}, {"model": "  ", "mode": "extra"}])
def test_incomplete_identity_uses_directory_for_both_fields(tmp_path, metadata):
    run = tmp_path / "demo_native_augment"
    run.mkdir()
    (run / "summary.json").write_text(json.dumps(metadata))

    result = CliRunner().invoke(analyze_results.app, ["summary", str(tmp_path), "--format", "json"])
    assert result.exit_code == 0, result.output
    row = json.loads(result.stdout)[run.name]
    assert (row["model"], row["mode"]) == ("demo", "native_augment")


def test_usage_does_not_drop_a_custom_mode_ending_in_baseline(tmp_path, monkeypatch):
    monkeypatch.setattr(analyze_results, "console", Console(width=160, color_system=None))
    run = tmp_path / "demo_new_baseline"
    run.mkdir()
    results = [{"instance_id": "one", "gitnexus_metrics": {"tool_calls": {"query": 1}}}]
    (run / "summary.json").write_text(json.dumps({"model": "demo", "mode": "new_baseline", "results": results}))

    result = CliRunner().invoke(analyze_results.app, ["gitnexus-usage", str(tmp_path)])
    assert result.exit_code == 0, result.output
    assert run.name in result.stdout
