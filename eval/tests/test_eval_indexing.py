import subprocess
from unittest.mock import Mock, patch

import pytest

from environments.gitnexus_docker import GitNexusDockerEnvironment


@pytest.fixture
def environment(tmp_path):
    with patch.object(GitNexusDockerEnvironment, "_start_container"):
        env = GitNexusDockerEnvironment(
            image="test", cache_dir=tmp_path, enable_gitnexus=False, timeout=13, gitnexus_timeout=217
        )
    env._save_cache = Mock()
    repo = {"repo": "example", "commit": "abc"}
    # A second lookup is a recursive retry, not a cold analysis.
    env._get_repo_info = Mock(side_effect=[repo])
    # Keep DockerEnvironment.execute real so the tests exercise its keyword-only timeout.
    with patch.object(env, "container_id", "test-container"), patch("subprocess.run", autospec=True) as docker:
        docker.return_value = subprocess.CompletedProcess([], 0, stdout="")
        yield env, tmp_path / env._make_cache_key(repo), docker


@pytest.mark.parametrize("skip, expected", [(True, ""), (False, " --embeddings")])
def test_cold_index_uses_supported_flags_and_configured_timeout(environment, skip, expected):
    env, _, docker = environment
    env.skip_embeddings = skip
    env._index_repository()
    docker.assert_called_once()
    assert docker.call_args.args[0][-1] == f"cd /testbed && npx gitnexus analyze . --index-only{expected} 2>&1"
    assert docker.call_args.kwargs["timeout"] == env.gitnexus_timeout
    env._save_cache.assert_called_once()


def test_empty_cache_directory_falls_through_once(environment):
    env, cache, docker = environment
    cache.mkdir()
    env._index_repository()
    docker.assert_called_once()
    assert "gitnexus analyze" in docker.call_args.args[0][-1]
    env._save_cache.assert_called_once()


@pytest.mark.parametrize("failure", ["copy", "extract", None])
def test_only_successful_restore_skips_analysis(environment, failure):
    env, cache, docker = environment
    cache.mkdir()
    (cache / "index.tar.gz").touch()

    def execute(argv, **kwargs):
        if failure == "copy" and argv[1] == "cp":
            raise OSError("copy failed")
        failed = failure == "extract" and "tar xzf" in argv[-1]
        return subprocess.CompletedProcess(argv, int(failed), stdout="")

    docker.side_effect = execute
    env._index_repository()
    assert sum(c.args[0][1] == "cp" for c in docker.call_args_list) == 1
    extracts = [c for c in docker.call_args_list if "tar xzf" in c.args[0][-1]]
    assert [c.kwargs["timeout"] for c in extracts] == ([] if failure == "copy" else [30])
    analyses = [c for c in docker.call_args_list if "gitnexus analyze" in c.args[0][-1]]
    assert [c.kwargs["timeout"] for c in analyses] == ([] if failure is None else [env.gitnexus_timeout])
    assert env._save_cache.call_count == len(analyses)


def test_failed_analysis_is_not_cached(environment):
    env, _, docker = environment
    docker.return_value = subprocess.CompletedProcess([], -1, stdout="0 files indexed")
    with pytest.raises(RuntimeError, match="gitnexus analyze failed"):
        env._index_repository()
    env._save_cache.assert_not_called()
