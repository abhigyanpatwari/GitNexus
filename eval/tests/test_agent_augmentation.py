import shlex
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


@pytest.mark.parametrize(
    "command",
    [
        "rg -g '*.py' needle src",
        "rg -t python needle src",
        'rg -n --glob "src dir/*.py" -T rust "needle" .',
        "rg --type=python -g'*.py' needle",
        "grep -A 3 needle src",
        "grep -nC3 needle src",
        "git grep -n -C 2 needle",
        "rg -B 1 -A 2 -e needle src",
        "rg -g '*.py' -eneedle src",
        "grep -ne'needle' src",
        "rg -t python --regexp=needle src",
    ],
)
def test_augmentation_uses_pattern_after_option_values(command):
    env = Mock()
    env.execute.return_value = {"output": "[GitNexus] context"}
    agent = GitNexusAgent(Mock(), env, gitnexus_mode="native_augment")

    agent._maybe_augment({"command": command}, {"output": "original"})

    env.execute.assert_called_once()
    assert env.execute.call_args.args[0]["command"].startswith('gitnexus-augment "needle"')


@pytest.mark.parametrize(
    "command", ["rg -g '*.py'", "rg -t python | cat", "rg -g | cat", "grep -C 100", "rg -g 'unfinished"]
)
def test_option_value_alone_is_not_a_search(command):
    assert GitNexusAgent._extract_search_pattern(command) is None


def test_augmentation_keeps_a_quoted_pattern_as_one_literal_argument():
    env = Mock()
    env.execute.return_value = {"output": ""}
    agent = GitNexusAgent(Mock(), env, gitnexus_mode="native_augment")
    pattern = 'a "quoted" name'
    agent._maybe_augment({"command": f"rg -t python '{pattern}' src"}, {"output": ""})
    assert shlex.split(env.execute.call_args.args[0]["command"])[:2] == ["gitnexus-augment", pattern]


def test_file_pattern_does_not_augment_the_search_path():
    assert GitNexusAgent._extract_search_pattern("grep -nf patterns.txt src") is None


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("rg - source.py", None),
        ("grep - source.py", None),
        ("bash -c 'rg \"needle\"' wrapper arg", "needle"),
        ("sh -c 'grep needle' wrapper", "needle"),
        ('PATTERN=needle; rg "$PATTERN" src', None),
        ("rg ${PATTERN} src", None),
        ("rg '$PATTERN' src", "$PATTERN"),
        ("rg prefix$(echo needle) src", None),
        ('rg "prefix$(echo needle)" src', None),
        ('rg "prefix`echo needle`" src', None),
        ('rg "needle$" src', "needle$"),
        ("rg needle $FILES", "needle"),
        ("ag -f needle src", "needle"),
        ("ag -G pattern needle src", "needle"),
        ("rg -rreplacement needle src", "needle"),
        ("rg -nr replacement needle src", "needle"),
        ("rg -E utf-8 needle src", "needle"),
        ("grep -E utf-8 needle src", "utf-8"),
        ("rg -M 200 -j 4 -d 2 needle src", "needle"),
        ("grep -r -D skip -d recurse needle src", "needle"),
        ("rg -e=needle src", "needle"),
        ("grep -e=needle src", "=needle"),
        ("rg --hidden --ignore-case --glob '*.py' needle", "needle"),
        ("grep --ignore-case --exclude-dir build needle src", "needle"),
        ("grep -E '(foo|bar)' src", "(foo|bar)"),
        ("rg '|literal' src", "|literal"),
        ("rg foo#bar src", "foo#bar"),
        ("rg '#needle' src", "#needle"),
        ("rg -g '*.py' # no pattern\necho done", None),
        ("rg -g '*.py' && echo done", None),
        ("rg -M 200", None),
        ("rg --file patterns.txt src", None),
        ("rg --unknown value needle", None),
        ("sh -c 'grep \"needle\"'", "needle"),
        ('bash -c "rg --hidden needle"', "needle"),
        ("sh -c 'echo ok' && rg needle src", "needle"),
    ],
)
def test_search_operand_respects_tool_and_shell_boundaries(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        (r'grep "Foo\$Bar" file', "Foo$Bar"),
        (r'grep "Foo\`Bar" file', "Foo`Bar"),
        (r"rg 'Foo\$Bar' src", r"Foo\$Bar"),
        (r'rg "Foo\\$Bar" src', None),
        (r'rg -e"Foo\.Bar" src', r"Foo\.Bar"),
    ],
)
def test_search_escapes_follow_shell_quoting(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ('bash -c "$SCRIPT"; rg needle src', "needle"),
        ('sh -c "$SCRIPT; rg decoy src" wrapper && grep needle file', "needle"),
        ('bash -c "$SCRIPT; rg decoy src"', None),
        ('sh -c "$SCRIPT; rg decoy src; rg needle', None),
    ],
)
def test_dynamic_script_does_not_hide_a_later_search(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected


@pytest.mark.parametrize("command", ["rg -e$'needle' src", "grep $'needle' file", "bash -c \"rg -e$'needle' src\""])
def test_ansi_c_quoting_is_not_a_literal_dollar(command):
    assert GitNexusAgent._extract_search_pattern(command) is None


def test_escape_does_not_join_a_literal_dollar_to_a_variable_name():
    assert GitNexusAgent._extract_search_pattern(r'grep "foo$\|bar" file') == r"foo$\|bar"


def test_escaped_dollar_before_a_quote_stays_literal():
    assert GitNexusAgent._extract_search_pattern(r"rg \$'needle' src") == "$needle"


def test_comment_after_a_dynamic_script_ends_at_the_newline():
    command = 'bash -c "$SCRIPT" # ; rg decoy src\nrg needle src'
    assert GitNexusAgent._extract_search_pattern(command) == "needle"



@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("rg -g '*.py' # rg decoy", None),
        ("rg -g '*.py' # rg decoy\nrg needle src", "needle"),
        ("rg -g '*.py' {needle,other} src", None),
        ("rg -g '*.py' '{needle,other}' src", "{needle,other}"),
    ],
)
def test_comments_and_brace_expansion_do_not_mislead_augmentation(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected



@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("grep -f 'rg needle src' file", None),
        ("sh -c 'rg \"$PATTERN\"' && grep needle file", "needle"),
    ],
)
def test_quoted_commands_and_dynamic_scripts_do_not_hide_outer_searches(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected
    



@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo ok # don't search here\nrg needle src", "needle"),
        ("sh -c 'rg -g \"*.py\" # no pattern'; grep needle file", "needle"),
        ("cd src && bash -c 'rg needle .'", "needle"),
    ],
)
def test_shell_comments_and_wrappers_do_not_hide_searches(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected
    



@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("grep {100..103} file", None),
        ("sh -c 'echo ok' && bash -c 'rg needle .'", "needle"),
        ("bash -c 'rg needle src' $(pwd)", "needle"),
    ],
)
def test_shell_sequences_and_nested_wrappers_are_safe(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected
    



@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("bash -c 'bash -c \"rg needle src\"'", "needle"),
        ("echo \"$(rg needle src)\"", "needle"),
                                ("echo \"`rg needle src`\"", "needle"),
        ("sh -c 'echo ok' > /tmp/out && rg needle src", "needle"),
    ],
)
def test_nested_substitutions_and_redirections_preserve_searches(command, expected):
    assert GitNexusAgent._extract_search_pattern(command) == expected
    
