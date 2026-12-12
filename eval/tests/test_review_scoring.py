import json
from dataclasses import replace
from pathlib import Path

import pytest

from workflow_bench.oracle_assets import OracleFileSnapshot, TaskOracleSnapshot
from workflow_bench.review_scoring import (
    ExpectedFinding,
    REVIEW_SCORING_POLICY,
    ReviewFinding,
    expected_findings,
    parse_review_output,
    score_review,
)


@pytest.mark.parametrize("noise", [False, True])
def test_complete_misses_are_measured_zero(noise):
    actual = (ReviewFinding("noise", "low", "other.py", 1, 1, "style", "s", "e", "r", False),) if noise else ()
    score = score_review("comment" if noise else "approve", actual, (expected(),))
    assert score["f1"] == score["weighted_f1"] == 0


def test_downgraded_blocker_loses_weight_and_blocker_credit():
    actual = ReviewFinding("a", "low", "src/api.ts", 20, 20, "correctness", "s", "e", "r", False)
    score = score_review("comment", (actual,), (expected(),))
    assert score["weighted_recall"] == 0.2
    assert score["blocker_recall"] == 0
    assert score["verdict_correct"] is False


@pytest.mark.parametrize("size", [2, 17, 100])
def test_maximum_matching_at_every_supported_size(size):
    a = ReviewFinding("a", "high", "src/api.ts", 1, 1, "a", "s", "e", "r", True)
    actual = [a, replace(a, finding_id="b", line=10, end_line=10, category="b")]
    labels = [
        expected(finding_id="broad", line_start=1, line_end=10, category="a"),
        expected(finding_id="tight", line_start=1, line_end=1, category="b"),
    ]
    for i in range(2, size):
        actual.append(replace(a, finding_id=str(i), path=f"{i}.py"))
        labels.append(expected(finding_id=str(i), path=f"{i}.py", line_start=1, line_end=1))
    for findings in (actual, list(reversed(actual))):
        for expected_labels in (labels, list(reversed(labels))):
            assert score_review("request_changes", findings, expected_labels)["true_positives"] == size


def test_dense_matching_handles_the_full_finding_limit():
    a = ReviewFinding("a", "high", "src/api.ts", 20, 20, "correctness", "s", "e", "r", True)
    actual = [replace(a, finding_id=str(i)) for i in range(100)]
    labels = [expected(finding_id=str(i)) for i in range(100)]
    assert score_review("request_changes", actual, labels)["true_positives"] == 100


@pytest.mark.parametrize("large_side", ["actual", "expected"])
def test_maximum_matching_with_asymmetric_large_inputs(large_side):
    a = ReviewFinding("a", "high", "src/api.ts", 1, 1, "a", "s", "e", "r", True)
    actual = [a, replace(a, finding_id="b", line=10, end_line=10, category="b")]
    labels = [
        expected(finding_id="broad", line_start=1, line_end=10, category="a"),
        expected(finding_id="tight", line_start=1, line_end=1, category="b"),
    ]
    for i in range(15):
        if large_side == "actual":
            actual.append(replace(a, finding_id=str(i), path=f"extra-{i}.py"))
        else:
            labels.append(expected(finding_id=str(i), path=f"extra-{i}.py"))
    assert score_review("request_changes", actual, labels)["true_positives"] == 2


def finding(**overrides):
    values = {
        "id": "actual-1",
        "severity": "high",
        "path": "src/api.ts",
        "line": 20,
        "end_line": 24,
        "category": "correctness",
        "scenario": "A missing guard lets an invalid request reach the sink.",
        "evidence": "The changed call at line 20 bypasses validate().",
        "recommendation": "Restore validation before the call.",
        "blocking": True,
    }
    values.update(overrides)
    return values


def expected(**overrides):
    values = {
        "finding_id": "expected-1",
        "severity": "high",
        "path": "src/api.ts",
        "line_start": 18,
        "line_end": 22,
        "category": "correctness",
    }
    values.update(overrides)
    return ExpectedFinding(**values)


def test_parse_review_output_requires_the_strict_schema(tmp_path: Path):
    output = tmp_path / "review-output.json"
    output.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "verdict": "request_changes",
                "findings": [finding()],
            }
        )
    )

    verdict, findings = parse_review_output(output)

    assert verdict == "request_changes"
    assert findings[0].path == "src/api.ts"
    assert findings[0].blocking is True


@pytest.mark.parametrize(
    "document, message",
    [
        ({"schema_version": 1, "verdict": "approve", "findings": [finding()]}, "approve"),
        (
            {
                "schema_version": 1,
                "verdict": "request_changes",
                "findings": [finding(blocking=False)],
            },
            "blocking",
        ),
        (
            {
                "schema_version": 1,
                "verdict": "comment",
                "findings": [finding(path="../escape.ts")],
            },
            "repository-relative",
        ),
        (
            # A line number no file has: span arithmetic must stay within float range.
            {
                "schema_version": 1,
                "verdict": "comment",
                "findings": [finding(end_line=10**400)],
            },
            "no greater than",
        ),
    ],
)
def test_parse_review_output_rejects_incoherent_or_unsafe_documents(tmp_path: Path, document, message):
    output = tmp_path / "review-output.json"
    output.write_text(json.dumps(document))
    with pytest.raises(ValueError, match=message):
        parse_review_output(output)


def test_expected_findings_are_loaded_from_hidden_snapshot_only():
    payload = json.dumps(
        {
            "schema_version": 1,
            "findings": [
                {
                    "id": "hidden-1",
                    "severity": "critical",
                    "path": "src/auth.ts",
                    "line_start": 40,
                    "line_end": 44,
                    "category": "security",
                }
            ],
        }
    ).encode()
    snapshot = TaskOracleSnapshot(
        command="true",
        command_digest="command",
        manifest_digest="manifest",
        digest="all",
        files=(
            OracleFileSnapshot(
                target="review-labels.json",
                payload=payload,
                sha256="payload",
            ),
        ),
    )

    assert expected_findings(snapshot)[0].finding_id == "hidden-1"


def test_score_review_matches_by_path_and_overlapping_range():
    actual = (
        ReviewFinding(
            finding_id="actual-1",
            severity="high",
            path="src/api.ts",
            line=20,
            end_line=24,
            category="correctness",
            scenario="scenario",
            evidence="evidence",
            recommendation="fix",
            blocking=True,
        ),
        ReviewFinding(
            finding_id="noise",
            severity="low",
            path="src/other.ts",
            line=1,
            end_line=1,
            category="style",
            scenario="noise",
            evidence="noise",
            recommendation="noise",
            blocking=False,
        ),
    )

    score = score_review("request_changes", actual, (expected(),))

    assert score["true_positives"] == 1
    assert score["false_positives"] == 1
    assert score["false_negatives"] == 0
    assert score["recall"] == 1
    assert score["precision"] == 0.5
    assert score["blocker_recall"] == 1
    assert score["verdict_correct"] is True


def test_score_review_is_independent_of_finding_list_order():
    expected_labels = (
        expected(finding_id="broad", line_start=1, line_end=10, category="a"),
        expected(finding_id="tight", line_start=5, line_end=5, category="b"),
    )
    first = ReviewFinding(
        finding_id="a",
        severity="high",
        path="src/api.ts",
        line=5,
        end_line=5,
        category="a",
        scenario="s",
        evidence="e",
        recommendation="r",
        blocking=True,
    )
    second = ReviewFinding(
        finding_id="b",
        severity="high",
        path="src/api.ts",
        line=1,
        end_line=1,
        category="b",
        scenario="s",
        evidence="e",
        recommendation="r",
        blocking=True,
    )
    forward = score_review("request_changes", (first, second), expected_labels)
    reverse = score_review("request_changes", (second, first), expected_labels)
    assert forward["true_positives"] == reverse["true_positives"]
    assert forward["false_positives"] == reverse["false_positives"]
    assert forward["false_negatives"] == reverse["false_negatives"]
    assert forward["weighted_f1"] == reverse["weighted_f1"]


def test_score_review_prefers_maximum_cardinality_over_greedy_category_match():
    expected_labels = (
        expected(finding_id="broad", line_start=1, line_end=10, category="a"),
        expected(finding_id="tight", line_start=1, line_end=1, category="b"),
    )
    actual = (
        ReviewFinding(
            finding_id="actual-1",
            severity="high",
            path="src/api.ts",
            line=1,
            end_line=1,
            category="a",
            scenario="s",
            evidence="e",
            recommendation="r",
            blocking=True,
        ),
        ReviewFinding(
            finding_id="actual-2",
            severity="high",
            path="src/api.ts",
            line=10,
            end_line=10,
            category="b",
            scenario="s",
            evidence="e",
            recommendation="r",
            blocking=True,
        ),
    )

    score = score_review("request_changes", actual, expected_labels)

    assert score["true_positives"] == 2
    assert score["false_positives"] == 0
    assert score["false_negatives"] == 0


def test_clean_control_rewards_an_empty_approval_and_penalizes_noise():
    clean = score_review("approve", (), ())
    noisy = score_review(
        "comment",
        (
            ReviewFinding(
                finding_id="noise",
                severity="medium",
                path="src/ok.ts",
                line=1,
                end_line=1,
                category="correctness",
                scenario="noise",
                evidence="noise",
                recommendation="noise",
                blocking=False,
            ),
        ),
        (),
    )

    assert clean["weighted_f1"] is None
    assert clean["precision"] is None
    assert clean["recall"] is None
    assert clean["clean_pass"] is True
    assert clean["verdict_correct"] is True
    assert noisy["false_positives"] == 1
    assert noisy["weighted_precision"] == 0
    assert noisy["recall"] is None
    assert noisy["clean_pass"] is False
    assert noisy["verdict_correct"] is False


def test_parse_review_output_names_the_actual_failure(tmp_path: Path):
    """One message per cause.

    Folding empty, malformed and encoding failures together makes a sandbox that
    left the artifact at 0 bytes indistinguishable from an encoding fault: every
    such cell reports "not valid UTF-8 JSON". A file the agent never created
    escaped that fold — lstat sat outside the try, so it raised
    FileNotFoundError — but only as a bare OSError, naming no cause at all.
    """

    missing = tmp_path / "never-written.json"
    with pytest.raises(ValueError, match="was never written"):
        parse_review_output(missing)

    empty = tmp_path / "empty.json"
    empty.touch()
    with pytest.raises(ValueError, match="is empty"):
        parse_review_output(empty)

    not_utf8 = tmp_path / "latin1.json"
    not_utf8.write_bytes(b'{"verdict": "\xff\xfe"}')
    with pytest.raises(ValueError, match="not valid UTF-8"):
        parse_review_output(not_utf8)

    prose = tmp_path / "prose.json"
    prose.write_text("Here is my review of the changes.", encoding="utf-8")
    with pytest.raises(ValueError, match="not valid JSON"):
        parse_review_output(prose)


def located(**overrides):
    values = {
        "finding_id": "actual-1",
        "severity": "high",
        "path": "src/api.ts",
        "line": 20,
        "end_line": 20,
        "category": "correctness",
        "scenario": "s",
        "evidence": "e",
        "recommendation": "r",
        "blocking": True,
    }
    values.update(overrides)
    return ReviewFinding(**values)


def test_whole_file_finding_does_not_match_a_label_it_merely_contains():
    labels = (expected(),)
    whole_file = located(line=1, end_line=100_000)
    score = score_review("request_changes", (whole_file,), labels)
    assert (score["true_positives"], score["false_positives"], score["false_negatives"]) == (0, 1, 1)
    assert score["weighted_f1"] == 0


def test_wide_finding_in_an_unrelated_category_matches_nothing():
    wide = located(line=10, end_line=1200, severity="low", category="style")
    score = score_review("comment", (wide,), (expected(line_start=500, line_end=544),))
    assert score["true_positives"] == 0


def test_whole_file_findings_score_below_a_precise_review():
    labels = (
        expected(finding_id="a", line_start=18, line_end=22),
        expected(finding_id="b", line_start=400, line_end=400),
    )
    precise = score_review("request_changes", (located(line=18, end_line=22),), labels)
    whole_file = score_review(
        "request_changes",
        (located(finding_id="w1", line=1, end_line=100_000), located(finding_id="w2", line=1, end_line=100_000)),
        labels,
    )
    assert whole_file["true_positives"] == 0
    assert whole_file["weighted_f1"] < precise["weighted_f1"]


def test_span_cap_boundary_for_a_narrow_label():
    labels = (expected(line_start=18, line_end=22),)  # span 5, so the 30-line floor applies
    at_cap = located(line=10, end_line=39)  # span 30
    over_cap = located(line=10, end_line=40)  # span 31
    assert score_review("request_changes", (at_cap,), labels)["true_positives"] == 1
    assert score_review("request_changes", (over_cap,), labels)["true_positives"] == 0


def test_span_cap_scales_with_a_wide_label():
    labels = (expected(line_start=1000, line_end=1064),)  # span 65, cap 195
    at_cap = located(line=1000, end_line=1194)  # span 195
    over_cap = located(line=1000, end_line=1195)  # span 196
    assert score_review("request_changes", (at_cap,), labels)["true_positives"] == 1
    assert score_review("request_changes", (over_cap,), labels)["true_positives"] == 0


def test_capped_finding_leaves_the_label_free_for_a_precise_one():
    labels = (expected(line_start=18, line_end=22),)
    findings = (located(finding_id="wide", line=1, end_line=5000), located(finding_id="tight", line=18, end_line=22))
    score = score_review("request_changes", findings, labels)
    assert (score["true_positives"], score["false_positives"]) == (1, 1)


def test_span_statistics_report_range_widening():
    labels = (expected(line_start=18, line_end=22),)
    findings = (
        located(finding_id="tight", line=18, end_line=22),  # span 5
        located(finding_id="wide", line=1, end_line=100),  # span 100, overlaps the label, over the cap
        located(finding_id="elsewhere", path="src/other.ts", line=1, end_line=500),  # wide but no label there
    )
    score = score_review("request_changes", findings, labels)
    assert score["finding_span_median"] == 100.0
    assert score["finding_span_max"] == 500
    assert score["overbroad_findings"] == 1


def test_span_statistics_are_empty_without_findings():
    score = score_review("approve", (), ())
    assert score["finding_span_median"] is None
    assert score["finding_span_max"] is None
    assert score["overbroad_findings"] == 0


def test_every_score_is_stamped_with_the_scoring_policy():
    assert score_review("approve", (), ())["scoring_policy"] == REVIEW_SCORING_POLICY
    assert score_review("comment", (located(),), (expected(),))["scoring_policy"] == REVIEW_SCORING_POLICY
