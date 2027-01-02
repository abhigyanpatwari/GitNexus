import json
import shutil
import subprocess
from pathlib import Path

import pytest

GitNexusDockerEnvironment = pytest.importorskip(
    "environments.gitnexus_docker"
).GitNexusDockerEnvironment
tool_registry = pytest.importorskip("tool_registry")
TOOL_SPECS = tool_registry.TOOL_SPECS
EVAL_DIR = Path(__file__).resolve().parents[1]
BASH = shutil.which("bash")


def test_render_query_script_uses_endpoint_and_fallback():
    script = GitNexusDockerEnvironment._render_tool_script(TOOL_SPECS["query"], "4848")
    assert "/tool/query" in script
    assert "gitnexus query" in script
    assert "GITNEXUS_EVAL_PORT" in script


def test_render_augment_script_skips_curl():
    script = GitNexusDockerEnvironment._render_tool_script(TOOL_SPECS["augment"], "4848")
    assert "/tool/" not in script
    assert "curl" not in script
    assert "gitnexus augment" in script


TEXT = 'type: "CALLS" \\ "C:\\new" & é' + "".join(map(chr, range(1, 32))) + "end"


@pytest.mark.skipif(BASH is None, reason="needs bash")
@pytest.mark.parametrize(
    ("key", "args", "payload"),
    [
        ("query", [TEXT, TEXT, TEXT], {"query": TEXT, "task_context": TEXT, "goal": TEXT}),
        ("query", ["login"], {"query": "login"}),
        ("context", [TEXT, TEXT], {"name": TEXT, "file_path": TEXT}),
        ("impact", [TEXT, "downstream"], {"target": TEXT, "direction": "downstream"}),
        ("cypher", [TEXT], {"query": TEXT}),
    ],
)
@pytest.mark.parametrize("legacy", [False, True], ids=["script", "gitnexus_tools.sh"])
def test_tools_send_valid_json(tmp_path, key, args, payload, legacy):
    spec = TOOL_SPECS[key]
    # This curl prints the request body, so the tool prints it as the answer.
    lines = ['curl() { while [ "$1" != "-d" ]; do shift; done; printf "%s" "$2"; }']
    if legacy:
        lines += [(EVAL_DIR / "bridge" / "gitnexus_tools.sh").read_text(encoding="utf-8"), f'{spec.bin_name} "$@"']
    else:
        lines.append(GitNexusDockerEnvironment._render_tool_script(spec, "4848"))
    script = tmp_path / "tool.sh"
    script.write_text("\n".join(lines), encoding="utf-8", newline="\n")

    result = subprocess.run([BASH, script.as_posix(), *args], capture_output=True, check=True, encoding="utf-8")

    assert json.loads(result.stdout) == payload
