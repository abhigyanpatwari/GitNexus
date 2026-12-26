from unittest.mock import Mock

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
