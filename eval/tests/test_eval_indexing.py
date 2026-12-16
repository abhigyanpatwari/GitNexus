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


def test_empty_cache_directory_falls_through_once(environment):
    env, cache = environment
    cache.mkdir()
    env._index_repository()
    env.execute.assert_called_once()
    assert "gitnexus analyze" in env.execute.call_args.args[0]["command"]
    env._save_cache.assert_called_once()


@pytest.mark.parametrize("failure", ["copy", "extract", None])
def test_only_successful_restore_skips_analysis(environment, failure):
    env, cache = environment
    cache.mkdir()
    (cache / "index.tar.gz").touch()

    def execute(action, **kwargs):
        failed = failure == "extract" and "tar xzf" in action["command"]
        return {"returncode": int(failed), "output": ""}

    env.execute.side_effect = execute
    with patch.object(env, "container_id", "test-container"), patch("subprocess.run") as copy:
        if failure == "copy":
            copy.side_effect = OSError("copy failed")
        env._index_repository()
        copy.assert_called_once()
    analyses = [c for c in env.execute.call_args_list if "gitnexus analyze" in c.args[0]["command"]]
    assert len(analyses) == (0 if failure is None else 1)
    assert env._save_cache.call_count == len(analyses)


def test_failed_analysis_is_not_cached(environment):
    env, _ = environment
    env.execute.return_value = {"returncode": -1, "output": "0 files indexed"}
    with pytest.raises(RuntimeError, match="gitnexus analyze failed"):
        env._index_repository()
    env._save_cache.assert_not_called()
