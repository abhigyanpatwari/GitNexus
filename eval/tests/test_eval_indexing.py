from unittest.mock import Mock, patch

import pytest

from environments.gitnexus_docker import GitNexusDockerEnvironment


@pytest.fixture
def environment(tmp_path):
    with patch.object(GitNexusDockerEnvironment, "_start_container"):
        env = GitNexusDockerEnvironment(image="test", cache_dir=tmp_path, enable_gitnexus=False)
    env.execute = Mock(return_value={"returncode": 0, "output": ""})
    env._save_cache = Mock()
    repo = {"repo": "example", "commit": "abc"}
    # A second lookup is a recursive retry, not a cold analysis.
    env._get_repo_info = Mock(side_effect=[repo])
    return env, tmp_path / env._make_cache_key(repo)


@pytest.mark.parametrize("skip, expected", [(True, ""), (False, " --embeddings")])
def test_cold_index_uses_supported_flags_and_configured_timeout(environment, skip, expected):
    env, _ = environment
    env.skip_embeddings = skip
    env._index_repository()
    env.execute.assert_called_once_with(
        {"command": f"cd /testbed && npx gitnexus analyze . --index-only{expected} 2>&1"},
        timeout=env.gitnexus_timeout,
    )
    env._save_cache.assert_called_once()


def test_failed_analysis_is_not_cached(environment):
    env, _ = environment
    env.execute.return_value = {"returncode": -1, "output": "0 files indexed"}
    with pytest.raises(RuntimeError, match="gitnexus analyze failed"):
        env._index_repository()
    env._save_cache.assert_not_called()
