from unittest.mock import Mock

import pytest

from agents.gitnexus_agent import GitNexusAgent


@pytest.mark.parametrize("command", ["git tag release", 'jq --arg name "demo" .', "tool --flag value"])
def test_non_search_suffix_does_not_trigger_augmentation(command):
    env = Mock()
    env.execute.return_value = {"output": "[GitNexus] unexpected context"}
    agent = GitNexusAgent(Mock(), env, gitnexus_mode="native_augment")

    assert agent._maybe_augment({"command": command}, {"output": "original"}) is None
    env.execute.assert_not_called()
    assert agent.gitnexus_metrics.augmentation_calls == 0


@pytest.mark.parametrize(
    "command",
    [
        'grep -n "needle" file',
        "git grep needle",
        "/usr/bin/rg needle",
        "cat file|ag needle",
        "git tag release && rg needle",
    ],
)
def test_extracts_the_real_search_pattern(command):
    assert GitNexusAgent._extract_search_pattern(command) == "needle"


@pytest.mark.parametrize("command", ["sh -c 'grep needle file'", 'bash -c "rg needle file"', r"\grep needle file"])
def test_quoted_and_escaped_searches_still_augment(command):
    env = Mock()
    env.execute.return_value = {"output": "[GitNexus] context"}
    agent = GitNexusAgent(Mock(), env, gitnexus_mode="native_augment")

    result = agent._maybe_augment({"command": command}, {"output": "original"})

    assert result == {"output": "original\n\n[GitNexus] context"}
    env.execute.assert_called_once()
    assert env.execute.call_args.args[0]["command"].startswith('gitnexus-augment "needle"')
    assert agent.gitnexus_metrics.augmentation_hits == 1


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo `grep needle file`", "needle"),
        ("echo $(rg needle file)", "needle"),
        ("tool --rg needle", None),
        ("other-grep needle", None),
        ("tool.ag needle", None),
        ("my_rg needle", None),
    ],
)
def test_search_tool_boundaries_in_shell_commands(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected


@pytest.mark.parametrize(
    ("tool", "expected"),
    [
        ("egrep", "needle"),
        ("fgrep", "needle"),
        ("zgrep", "needle"),
        ("bzgrep", "needle"),
        ("xzgrep", "needle"),
        ("pgrep", None),
        ("notgrep", None),
    ],
)
def test_grep_variants_match_only_file_search_tools(tool, expected):
    assert GitNexusAgent._extract_search_pattern(f"/usr/bin/{tool} -n needle file") == expected
