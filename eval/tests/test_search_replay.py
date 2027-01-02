import io
import json
import sys

import pytest

from analysis.search_replay import main, score_search_replay


def archive():
    stock = json.dumps(
        {
            "process_symbols": [{"filePath": "a.py"}, {"filePath": "a.py"}, {}],
            "definitions": [{"filePath": f"{char}.py"} for char in "bcdef"],
        }
    )
    return {
        "files": [f"{char}.py" for char in "abcdef"] + ["src/two words.py"],
        "cases": [
            {"id": "first", "reference": ["e.py", "f.py"], "stock": stock, "compact": "f.py:11 café\ne.py:8 other\n"},
            {
                "id": "repeat",
                "reference": ["f.py"],
                "stock": stock,
                "compact": "src/two words.py:4 name\na.py\na.py:2 bar\nf.py:7\n",
            },
            {"id": "unpaired", "reference": ["a.py"], "stock": stock},
        ],
    }


def test_score_distinct_files_in_display_order_and_only_paired_bytes(monkeypatch, capsys):
    data = archive()
    raw = json.dumps(data, ensure_ascii=False).encode()
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw)))
    monkeypatch.setattr(sys, "argv", ["search_replay"])
    main()
    report = json.loads(capsys.readouterr().out)
    assert report["pairs"] == 2
    assert report["missing"] == {"unpaired": ["compact"]}
    assert report["ranks"] == {"first": {"stock": 5, "compact": 1}, "repeat": {"stock": 6, "compact": 3}}
    first, repeat, _ = data["cases"]
    assert report["totals"] == {
        "stock": {"top1": 0, "top5": 1, "stdout_bytes": 2 * len(first["stock"].encode())},
        "compact": {"top1": 1, "top5": 2, "stdout_bytes": len((first["compact"] + repeat["compact"]).encode())},
    }


def test_empty_results_are_misses_not_missing_trials():
    data = archive()
    case = data["cases"][0]
    case.update(stock='{"process_symbols":[],"definitions":[]}', compact="No file pointers found.\n")
    assert score_search_replay(data)["ranks"]["first"] == {"stock": None, "compact": None}


@pytest.mark.parametrize(
    "arm, value",
    [
        ("stock", '{"partial": true, "process_symbols": [], "definitions": []}'),
        ("stock", '{"error":"no index"}'),
        ("compact", "Partial results\na.py:3\n"),
        ("compact", ""),
        ("compact", "unknown.py:1 foo"),
        ("id", "repeat"),
    ],
)
def test_bad_capture_cannot_silently_improve_ranks(arm, value):
    data = archive()
    data["cases"][0][arm] = value
    with pytest.raises(ValueError):
        score_search_replay(data)


@pytest.mark.parametrize("section", ["process_symbols", "definitions"])
def test_unknown_stock_file_cannot_shift_ranks(section, monkeypatch, capsys):
    data = archive()
    case = data["cases"][0]
    stock = json.loads(case["stock"])
    stock[section].insert(0, {"filePath": "outside.py"})
    case["stock"] = json.dumps(stock)
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(json.dumps(data).encode())))
    monkeypatch.setattr(sys, "argv", ["search_replay"])

    with pytest.raises(SystemExit) as exc:
        main()

    assert exc.value.code == 2
    output = capsys.readouterr()
    assert output.out == ""
    assert "first" in output.err
    assert "outside.py" in output.err


def test_stock_paths_use_raw_snapshot_names_not_terminal_escapes():
    data = archive()
    path = "tab\tname.py"
    data["files"].append(path)
    stock = json.dumps({"process_symbols": [{"filePath": path}], "definitions": []})
    data["cases"][0].update(stock=stock, compact=r'"tab\tname.py":1 name', reference=[path])
    assert score_search_replay(data)["ranks"]["first"] == {"stock": 1, "compact": 1}


def test_ambiguous_compact_location_is_rejected():
    data = archive()
    data["files"].append("f.py:11")
    with pytest.raises(ValueError, match="ambiguous"):
        score_search_replay(data)


@pytest.mark.parametrize(
    "raw, displayed",
    [
        ("a\nb.ts", r'"a\nb.ts"'),
        ('a\t"b".ts', r'"a\t\"b\".ts"'),
        ("x\x85 y.ts", r'"x\u0085 y.ts"'),
        ("a\u2028b.ts", r"a\u2028b.ts"),
    ],
)
def test_compact_terminal_escapes_resolve_to_raw_paths(raw, displayed):
    data = archive()
    data["files"].append(raw)
    data["cases"][0].update(reference=[raw], compact=f"{displayed}:3 name\n")
    assert score_search_replay(data)["ranks"]["first"]["compact"] == 1


def test_escaped_and_literal_file_name_collision_is_ambiguous():
    data = archive()
    data["files"].extend(["a\nb.ts", r'"a\nb.ts"'])
    data["cases"][0]["compact"] = r'"a\nb.ts":3'
    with pytest.raises(ValueError, match="ambiguous"):
        score_search_replay(data)


@pytest.mark.parametrize(
    "stdout, path",
    [
        ("Partial results\nf.py:11\n", "Partial"),
        ("Partial results\r\nf.py:11\r\n", "Partial results"),
        ("No file pointers found.\n", "No file pointers found."),
        ("No file pointers found.", "No"),
    ],
)
def test_compact_status_cannot_be_scored_as_a_file(stdout, path):
    data = archive()
    data["files"].append(path)
    data["cases"][0]["compact"] = stdout
    with pytest.raises(ValueError):
        score_search_replay(data)


def test_paired_notices_count_toward_bytes_but_not_rank():
    data = archive()
    data["files"].extend(["Warning", "Reindex"])
    case = data["cases"][0]
    data["cases"] = [case]
    stock = json.loads(case["stock"])
    stock.update(warning="Warning from CLI", staleness={"status": "behind", "hint": "Reindex"})
    case.update(stock=json.dumps(stock), compact="Warning from CLI\nReindex\nf.py:11\n")
    report = score_search_replay(data)
    assert report["ranks"]["first"]["compact"] == 1
    assert report["totals"]["compact"]["stdout_bytes"] == len(case["compact"].encode())


@pytest.mark.parametrize("reply", ["a.py:2\n", "behind\n"])
def test_mismatched_or_incomplete_compact_notices_are_rejected(reply):
    data = archive()
    case = data["cases"][0]
    stock = json.loads(case["stock"])
    stock.update(staleness={"status": "behind"})
    case.update(stock=json.dumps(stock), compact=reply)
    with pytest.raises(ValueError):
        score_search_replay(data)


def test_invalid_archive_exits_without_a_report(monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b"{}")))
    monkeypatch.setattr(sys, "argv", ["search_replay"])
    with pytest.raises(SystemExit) as exc:
        main()
    assert exc.value.code == 2
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize(
    ("metadata", "header"),
    [
        ({"indexedBranch": "feature"}, "Indexed branch: feature\n"),
        ({"indexedBranch": "a\tb"}, 'Indexed branch: "a\\tb"\n'),
        ({"graph_integrity": {"status": "unverified", "note": "Check references"}}, "Check references\n"),
        (
            {
                "indexedBranch": "feature",
                "warning": "Warning",
                "graph_integrity": {"status": "unverified", "note": "Check references"},
                "staleness": {"status": "behind"},
            },
            "Indexed branch: feature\nWarning\nCheck references\nbehind\n",
        ),
        ({"graph_integrity": {"status": "verified", "note": "Not displayed"}}, ""),
    ],
)
def test_replay_validates_cli_headers_without_ranking_them(metadata, header):
    data = archive()
    data["files"].extend(["Indexed", "Check", "Warning", "behind"])
    case = data["cases"][0]
    data["cases"] = [case]
    case.update(stock=json.dumps({**json.loads(case["stock"]), **metadata}), compact=header + "f.py:11\n")
    report = score_search_replay(data)
    assert report["ranks"]["first"]["compact"] == 1
    assert report["totals"]["compact"]["stdout_bytes"] == len(case["compact"].encode())

    if header:
        for reply in ("f.py:11\n", "different\n" + header + "f.py:11\n", header):
            case["compact"] = reply
            with pytest.raises(ValueError):
                score_search_replay(data)


@pytest.mark.parametrize(
    "metadata",
    [{"indexedBranch": 42}, {"graph_integrity": "unverified"}, {"graph_integrity": {"status": "unverified", "note": 7}}],
)
def test_replay_rejects_invalid_header_metadata(metadata):
    data = archive()
    case = data["cases"][0]
    case["stock"] = json.dumps({**json.loads(case["stock"]), **metadata})
    with pytest.raises(ValueError):
        score_search_replay(data)


def test_branch_header_does_not_hide_a_partial_result():
    data = archive()
    data["files"].append("Partial")
    case = data["cases"][0]
    case["stock"] = json.dumps({**json.loads(case["stock"]), "indexedBranch": "main"})
    case["compact"] = "Indexed branch: main\nPartial results\nf.py:11\n"
    with pytest.raises(ValueError):
        score_search_replay(data)


@pytest.mark.parametrize("extra_files", [[], ["Indexed"]])
@pytest.mark.parametrize(("body", "rank"), [("f.py:11", 1), ("No file pointers found.", None)])
def test_branch_is_reported_only_by_the_compact_backend(extra_files, body, rank):
    data = archive()
    data["files"].extend(extra_files)
    case = data["cases"][0]
    data["cases"] = [case]
    stock = json.loads(case["stock"])
    stock["staleness"] = {"status": "behind"}
    case.update(stock=json.dumps(stock), compact=f"Indexed branch: release\nbehind\n{body}\n")
    report = score_search_replay(data)
    assert report["ranks"]["first"]["compact"] == rank
    assert report["totals"]["compact"]["stdout_bytes"] == len(case["compact"].encode())


@pytest.mark.parametrize("body", ["", "Partial results\nf.py:11\n", "Indexed branch: second\nf.py:11\n"])
def test_compact_only_branch_requires_a_complete_reply(body):
    data = archive()
    data["files"].extend(["Indexed", "Partial"])
    data["cases"][0]["compact"] = "Indexed branch: release\n" + body
    with pytest.raises(ValueError):
        score_search_replay(data)


def test_branch_like_file_location_is_not_discarded():
    data = archive()
    path = "Indexed branch: release"
    data["files"].append(path)
    case = data["cases"][0]
    case["compact"] = f"{path}:2 name\nf.py:11\n"
    assert score_search_replay(data)["ranks"]["first"]["compact"] == 2


def test_compact_only_branch_does_not_rank_an_indexed_file():
    data = archive()
    data["files"].append("Indexed")
    data["cases"][0]["compact"] = "Indexed branch: release\nf.py:11\n"
    assert score_search_replay(data)["ranks"]["first"]["compact"] == 1

    data["files"].append("Indexed branch: release")
    with pytest.raises(ValueError, match="ambiguous"):
        score_search_replay(data)
