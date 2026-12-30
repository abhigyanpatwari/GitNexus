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
