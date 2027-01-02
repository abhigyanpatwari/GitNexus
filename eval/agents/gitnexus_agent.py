"""
GitNexus-Enhanced Agent for SWE-bench Evaluation

Extends mini-swe-agent's DefaultAgent with:
1. Native augment mode: GitNexus tools via eval-server + grep enrichment (recommended)
2. Native mode: GitNexus tools via eval-server only
3. Baseline mode: Pure mini-swe-agent (no GitNexus — control group)

The agent class itself is minimal — the heavy lifting is in:
- Prompt selection (system + instance templates per mode)
- Observation post-processing (grep result augmentation)
- Metrics tracking (which tools the agent actually uses)

Template structure (matches mini-swe-agent's expectations):
  system_template  → system message: persona + format rules + tool reference
  instance_template → first user message: task + workflow + rules + examples
"""

import logging
import re
import time
from enum import Enum
from pathlib import Path

from constants import AUGMENT_TIMEOUT_SECONDS
from minisweagent import Environment, Model
from minisweagent.agents.default import AgentConfig, DefaultAgent
from tool_registry import BINARIES_BY_KEY, TOOL_METRIC_KEYS

logger = logging.getLogger("gitnexus_agent")

PROMPTS_DIR = Path(__file__).parent.parent / "prompts"


# Keep the tool-specific arities in sync with gitnexus/hooks/claude/search-command-pattern.cjs.
_SHORT_VALUES = {"rg": "ABCEMTdgjmrt", "grep": "ABCDXdm", "ag": "ABCGm"}
_COMMON_VALUES = {"--after-context", "--before-context", "--context", "--max-count"}
_LONG_VALUES = {
    "rg": _COMMON_VALUES | {
        "--glob", "--iglob", "--type", "--type-not", "--type-add", "--type-clear", "--encoding",
        "--engine", "--max-columns", "--max-depth", "--max-filesize", "--threads", "--replace",
        "--color", "--colors", "--pre", "--pre-glob", "--ignore-file", "--sort", "--sortr",
        "--context-separator", "--field-context-separator", "--field-match-separator",
        "--path-separator", "--dfa-size-limit", "--regex-size-limit", "--hostname-bin", "--hyperlink-format",
    },
    "grep": _COMMON_VALUES | {
        "--binary-files", "--devices", "--directories", "--exclude", "--exclude-dir",
        "--exclude-from", "--group-separator", "--include", "--label",
    },
    "ag": _COMMON_VALUES | {"--ignore", "--ignore-dir", "--depth", "--file-search-regex"},
}
_SWITCHES = {
    "--ignore-case", "--case-sensitive", "--smart-case", "--hidden", "--no-ignore", "--no-heading",
    "--line-number", "--no-line-number", "--with-filename", "--no-filename", "--files-with-matches",
    "--fixed-strings", "--word-regexp", "--line-regexp", "--invert-match", "--only-matching",
    "--recursive", "--extended-regexp", "--perl-regexp", "--pcre2", "--multiline", "--count",
    "--quiet", "--text", "--follow", "--json", "--column", "--no-config", "--no-messages",
}


def _long_option(tool: str, token: str) -> tuple[str, str | None]:
    name, equals, value = token.partition("=")
    if name in ("--", "--regexp"):
        return "pattern", value if equals else None
    if name in _LONG_VALUES[tool]:
        return "value", value if equals else None
    if name in _SWITCHES or (tool == "grep" and name in ("--color", "--colour")):
        return "switch", None
    return "stop", None


def _search_option(tool: str, token: str) -> tuple[str, str | None]:
    """Classify one option and keep attached values out of the flag cluster."""
    if token in {"-h", "-V", "--help", "--version"}:
        return "stop", None
    if token.startswith("--"):
        return _long_option(tool, token)
    stop = "g" if tool == "ag" else "f"
    # Only the first value-taking flag can be part of the cluster.
    match = re.search(f"[e{stop}{_SHORT_VALUES[tool]}]", token)
    if not match:
        return "switch", None
    if match[0] == stop:
        return "stop", None
    value = token[match.end():] or None
    if tool == "rg" and value:
        value = value.removeprefix("=")
    return ("pattern" if match[0] == "e" else "value"), value


# Read one shell argument at a time. Quoted fragments can adjoin plain text (-e"foo").
_FRAGMENT = re.compile(r'''\\.|'[^']*'|"(?:\\.|[^"\\])*+"|[^\s'"\\;&|()<>`]+''')
_EXPANSION = re.compile(r"\$[\w{(@*#?$!\[\-]|`")
_BRACE_EXPANSION = re.compile(r"\{[^,{]*+,[^{}]*+\}|\{[^.{}]*+\.\.[^{}]*+\}")


def _literal_fragment(raw: str, *, before_single_quote: bool) -> str:
    if raw.startswith("'"):
        return raw[1:-1]
    if raw.startswith("\\"):
        return raw[1:]
    if before_single_quote and raw.endswith("$"):
        raise ValueError("ANSI-C quoting requires shell decoding")
    # Mask escapes rather than deleting them: a literal $ before \| must not join the next word.
    if not raw.startswith('"') and _BRACE_EXPANSION.search(raw):
        raise ValueError("Search depends on shell brace expansion")
    if _EXPANSION.search(re.sub(r"\\.", " ", raw)):
        raise ValueError("Search depends on shell expansion")
    if raw.startswith('"'):
        return re.sub(r'\\(["\\$`])', r"\1", raw[1:-1])
    return raw


def _search_words(arguments: str):
    """Stop at unquoted operators and comments. Never evaluate shell input."""
    pos = 0
    while pos < len(arguments):
        if arguments[pos] in " \t\r":
            pos += 1
            continue
        if arguments[pos] in "#;&|()<>`\n":
            return
        parts = []
        while match := _FRAGMENT.match(arguments, pos):
            pos = match.end()
            parts.append(_literal_fragment(match[0], before_single_quote=arguments.startswith("'", pos)))
        if arguments.startswith("(", pos):
            raise ValueError("Command substitution")
        if not parts or arguments[pos:pos + 1] in ("'", '"', "\\", "`"):
            raise ValueError("Incomplete or dynamic argument")
        yield "".join(parts)


def _skip_shell_redirection(arguments: str, pos: int) -> int | None:
    if not (arguments.startswith("&>", pos) or arguments[pos] in "<>"):
        return None
    pos += 2 if arguments.startswith("&>", pos) else 1
    if pos < len(arguments) and arguments[pos] in "><&":
        pos += 1
    while pos < len(arguments) and arguments[pos] in " \t\r":
        pos += 1
    return pos


def _skip_command_substitution(arguments: str, pos: int) -> int:
    depth = 1
    pos += 2
    while pos < len(arguments) and depth:
        if arguments[pos] == "\\":
            pos += 2
            continue
        if arguments[pos] == "(":
            depth += 1
        elif arguments[pos] == ")":
            depth -= 1
        pos += 1
    return pos


def _after_shell_command(arguments: str) -> str:
    """Skip an opaque script, redirections, and positional arguments to a separator."""
    pos = 0
    while pos < len(arguments):
        redirected = _skip_shell_redirection(arguments, pos)
        if redirected is not None:
            pos = redirected
            continue
        char = arguments[pos]
        if char in ";&|\n":
            return arguments[pos + 1:]
        if char in " \t\r":
            pos += 1
            continue
        if char == "#":
            return arguments[pos:].partition("\n")[2]
        if arguments.startswith("$(", pos):
            pos = _skip_command_substitution(arguments, pos)
            continue
        fragment = _FRAGMENT.match(arguments, pos)
        if not fragment:
            raise ValueError("Cannot identify the end of the shell command")
        pos = fragment.end()
    return ""


def _advance_shell_comment_state(state: dict[str, bool], char: str) -> None:
    if state["comment"]:
        if char in "\r\n":
            state["comment"] = False
            state["word_start"] = True
        return
    if state["escaped"]:
        state["escaped"] = False
        state["word_start"] = False
        return
    if char == "\\" and not state["single"]:
        state["escaped"] = True
        state["word_start"] = False
        return
    if char == "'" and not state["double"]:
        state["single"] = not state["single"]
        state["word_start"] = False
        return
    if char == '"' and not state["single"]:
        state["double"] = not state["double"]
        state["word_start"] = False
        return
    if not state["single"] and not state["double"] and char in " \t\r\n;&|()<>":
        state["word_start"] = True
        return
    if not state["single"] and not state["double"] and char == "#" and state["word_start"]:
        state["comment"] = True
        return
    state["word_start"] = False


def _in_shell_comment(command: str, end: int) -> bool:
    """Return whether *end* falls after an unquoted shell comment marker."""
    state = {"single": False, "double": False, "escaped": False, "comment": False, "word_start": True}
    for char in command[:end]:
        _advance_shell_comment_state(state, char)
    return state["comment"]


def _advance_backtick(command: str, index: int, state: dict[str, bool]) -> int:
    if command[index] == "\\":
        return min(index + 2, len(command))
    if command[index] == chr(96):
        state["substitution_backtick"] = False
    return index + 1


def _advance_substitution_structure(command: str, index: int, state: dict[str, bool | int]) -> int:
    if command.startswith("$(", index):
        state["substitution_depth"] += 1
        return index + 2
    if command[index] == ")":
        state["substitution_depth"] -= 1
        if state["substitution_depth"] == 0:
            state["substitution_single"] = False
            state["substitution_double"] = False
    return index + 1


def _advance_substitution_quote(command: str, index: int, state: dict[str, bool | int]) -> int:
    char = command[index]
    if state["substitution_escaped"]:
        state["substitution_escaped"] = False
    elif char == "\\" and not state["substitution_single"]:
        state["substitution_escaped"] = True
    elif char == "'" and not state["substitution_double"]:
        state["substitution_single"] = not state["substitution_single"]
    elif char == '"' and not state["substitution_single"]:
        state["substitution_double"] = not state["substitution_double"]
    elif not state["substitution_single"] and not state["substitution_double"]:
        return _advance_substitution_structure(command, index, state)
    return index + 1



def _advance_outer_comment(char: str, index: int, state: dict[str, bool | int]) -> int:
    if char in "\r\n":
        state["comment"] = False
        state["word_start"] = True
    return index + 1


def _advance_outer_unquoted(char: str, index: int, state: dict[str, bool | int]) -> int:
    if char in " \t\r\n;&|()<>":
        state["word_start"] = True
        return index + 1
    if char == "#" and state["word_start"]:
        state["comment"] = True
        return index + 1
    state["word_start"] = False
    return index + 1


def _advance_outer_quote(command: str, index: int, state: dict[str, bool | int]) -> int:
    char = command[index]
    if state["comment"]:
        return _advance_outer_comment(char, index, state)
    if state["escaped"]:
        state["escaped"] = False
        state["word_start"] = False
        return index + 1
    if char == "\\" and not state["single"]:
        state["escaped"] = True
        state["word_start"] = False
        return index + 1
    if char == "'" and not state["double"]:
        state["single"] = not state["single"]
        state["word_start"] = False
        return index + 1
    if char == '"' and not state["single"]:
        state["double"] = not state["double"]
        state["word_start"] = False
        return index + 1
    if char == chr(96) and not state["single"]:
        state["substitution_backtick"] = True
        return index + 1
    if char == "$" and not state["single"] and command.startswith("$(", index):
        state["substitution_depth"] = 1
        state["substitution_single"] = False
        state["substitution_double"] = False
        state["substitution_escaped"] = False
        return index + 2
    if not state["single"] and not state["double"]:
        return _advance_outer_unquoted(char, index, state)
    state["word_start"] = False
    return index + 1



def _in_shell_quote(command: str, end: int) -> bool:
    """Return whether *end* falls inside an unclosed shell quote."""
    state: dict[str, bool | int] = {
        "single": False, "double": False, "escaped": False, "comment": False,
        "word_start": True, "substitution_depth": 0, "substitution_single": False,
        "substitution_double": False, "substitution_escaped": False, "substitution_backtick": False,
    }
    index = 0
    while index < end:
        if state["substitution_backtick"]:
            index = _advance_backtick(command, index, state)
        elif state["substitution_depth"]:
            index = _advance_substitution_quote(command, index, state)
        else:
            index = _advance_outer_quote(command, index, state)
    if state["substitution_depth"]:
        return bool(state["substitution_single"] or state["substitution_double"])
    return bool((state["single"] or state["double"]) and not state["substitution_backtick"])





def _is_shell_assignment(token: str) -> bool:
    name, separator, value = token.partition("=")
    return bool(separator and value and name.isidentifier())


def _shell_at_command_position(command: str, start: int) -> bool:
    """Only treat shell wrappers as commands, not search operands such as "grep bash -c"."""
    prefix = command[:start]
    segment = re.split(r"[;&|()\n]", prefix)[-1]
    segment = segment.rsplit("$(", 1)[-1]
    tokens = segment.split()
    return not tokens or all(_is_shell_assignment(token) for token in tokens)



def _unwrap_shell(command: str) -> str:
    """Unwrap shell -c scripts, including nested and later wrappers."""
    shell = next(
        (
            match
            for match in re.finditer(r"(?<![\w.-])(?:/\S*/)?(?:ba)?sh\s+-[a-z]*c\s+", command)
            if _shell_at_command_position(command, match.start())
            and not _in_shell_comment(command, match.start())
            and not _in_shell_quote(command, match.start())
        ),
        None,
    )
    if not shell:
        return command
    prefix = command[:shell.start()]
    arguments = command[shell.end():]
    try:
        script = next(_search_words(arguments), "")
    except ValueError:
        try:
            suffix = _after_shell_command(arguments).lstrip(";&| \t")
        except ValueError:
            suffix = ""
        return _unwrap_shell(f"{prefix}{suffix}") if suffix else prefix
    try:
        suffix = _after_shell_command(arguments).lstrip(";&| \t")
    except ValueError:
        suffix = ""
    script = _unwrap_shell(script)
    if re.search(r"(?:grep|rg|ag)[ \t]", script):
        combined = f"{script}\n{suffix}" if suffix else script
        return f"{prefix}{combined}"
    # The first wrapper may be unrelated; continue with any later shell command.
    return _unwrap_shell(f"{prefix}{suffix}") if suffix else prefix


def _search_operand(tool: str, arguments: str) -> str | None:
    """Read the first search term, stopping at comments and shell operators."""
    tool = "grep" if tool.endswith("grep") else tool
    words = _search_words(arguments)
    for token in words:
        if token == "-" or not token.startswith("-"):
            return token
        kind, value = _search_option(tool, token)
        if kind == "stop":
            return None
        if kind == "pattern":
            return value if value is not None else next(words, None)
        if kind == "value" and value is None:
            next(words, None)
    return None


class GitNexusMode(str, Enum):
    """Evaluation modes for GitNexus integration."""
    BASELINE = "baseline"               # No GitNexus — pure mini-swe-agent
    NATIVE = "native"                   # GitNexus tools via eval-server
    NATIVE_AUGMENT = "native_augment"   # Native tools + grep enrichment (recommended)


class GitNexusAgentConfig(AgentConfig):
    """Extended config for GitNexus evaluation agent."""
    gitnexus_mode: GitNexusMode = GitNexusMode.BASELINE
    augment_timeout: float = AUGMENT_TIMEOUT_SECONDS
    augment_min_pattern_length: int = 3
    track_gitnexus_usage: bool = True


class GitNexusAgent(DefaultAgent):
    """
    Agent that optionally enriches its capabilities with GitNexus code intelligence.

    In BASELINE mode, behaves identically to DefaultAgent.
    In NATIVE mode, GitNexus tools are available as bash commands via eval-server.
    In NATIVE_AUGMENT mode, GitNexus tools + automatic grep result enrichment.
    """

    def __init__(self, model: Model, env: Environment, *, config_class: type = GitNexusAgentConfig, **kwargs):
        mode = kwargs.get("gitnexus_mode", GitNexusMode.BASELINE)
        if isinstance(mode, str):
            mode = GitNexusMode(mode)

        # Load system template
        system_file = PROMPTS_DIR / f"system_{mode.value}.jinja"
        if system_file.exists() and "system_template" not in kwargs:
            kwargs["system_template"] = system_file.read_text()

        # Load instance template
        instance_file = PROMPTS_DIR / f"instance_{mode.value}.jinja"
        if instance_file.exists() and "instance_template" not in kwargs:
            kwargs["instance_template"] = instance_file.read_text()

        super().__init__(model, env, config_class=config_class, **kwargs)
        self.gitnexus_mode = mode
        self.gitnexus_metrics = GitNexusMetrics()

    def execute_actions(self, message: dict) -> list[dict]:
        """Execute actions with optional GitNexus augmentation and tracking."""
        if self.config.track_gitnexus_usage:
            self._track_tool_usage(message)

        outputs = [self.env.execute(action) for action in message.get("extra", {}).get("actions", [])]

        # Augment grep/find observations in NATIVE_AUGMENT mode
        if self.gitnexus_mode == GitNexusMode.NATIVE_AUGMENT:
            actions = message.get("extra", {}).get("actions", [])
            for i, (action, output) in enumerate(zip(actions, outputs)):
                augmented = self._maybe_augment(action, output)
                if augmented:
                    outputs[i] = augmented

        return self.add_messages(
            *self.model.format_observation_messages(message, outputs, self.get_template_vars())
        )

    def _maybe_augment(self, action: dict, output: dict) -> dict | None:
        """
        If the action is a search command (grep, find, rg, ag), augment the output
        with GitNexus knowledge graph context.
        """
        command = action.get("command", "")
        if not command:
            return None

        pattern = self._extract_search_pattern(command)
        if not pattern or len(pattern) < self.config.augment_min_pattern_length:
            return None

        start = time.time()
        try:
            # The parser removed shell quoting. Preserve the operand as literal data.
            literal = re.sub(r'([`"$\\])', r'\\\1', pattern)
            augment_result = self.env.execute({
                "command": f'gitnexus-augment "{literal}" 2>&1 || true',
                "timeout": self.config.augment_timeout,
            })
            elapsed = time.time() - start
            self.gitnexus_metrics.augmentation_calls += 1
            self.gitnexus_metrics.augmentation_time += elapsed

            augment_text = augment_result.get("output", "").strip()
            if augment_text and "[GitNexus]" in augment_text:
                original_output = output.get("output", "")
                output = dict(output)
                output["output"] = f"{original_output}\n\n{augment_text}"
                self.gitnexus_metrics.augmentation_hits += 1
                return output
        except Exception as e:
            logger.debug(f"Augmentation failed for pattern '{pattern}': {e}")
            self.gitnexus_metrics.augmentation_errors += 1

        return None

    @staticmethod
    def _extract_search_pattern(command: str) -> str | None:
        """Extract the search pattern from a grep-family, rg, or ag command."""
        try:
            command = _unwrap_shell(command)
        except ValueError:
            return None
        # Match a tool name, not the end of another word such as "tag" or "--arg".
        grep = r"(?:bz|xz|z)?[ef]?grep"
        search = rf"(?<![\w.-])({grep}|rg|ag)[ \t]+"
        for match in re.finditer(search, command):
            if _in_shell_comment(command, match.start()) or _in_shell_quote(command, match.start()):
                continue
            try:
                result = _search_operand(match.group(1), command[match.end():])
            except ValueError:  # Incomplete quoting or a dynamic search term.
                continue
            if result and not result.startswith(("/", ".", "-")):
                return result

        return None

    def _track_tool_usage(self, message: dict):
        """Track which GitNexus tools the agent uses."""
        for action in message.get("extra", {}).get("actions", []):
            command = action.get("command", "")
            for key, binary in BINARIES_BY_KEY.items():
                if binary in command and key in self.gitnexus_metrics.tool_calls:
                    self.gitnexus_metrics.tool_calls[key] += 1
                    break

    def serialize(self, *extra_dicts) -> dict:
        """Serialize with GitNexus-specific metrics."""
        gitnexus_data = {
            "info": {
                "gitnexus": {
                    "mode": self.gitnexus_mode.value,
                    "metrics": self.gitnexus_metrics.to_dict(),
                },
            },
        }
        return super().serialize(gitnexus_data, *extra_dicts)


class GitNexusMetrics:
    """Tracks GitNexus-specific metrics during evaluation."""

    def __init__(self):
        self.tool_calls: dict[str, int] = {key: 0 for key in TOOL_METRIC_KEYS}
        self.augmentation_calls: int = 0
        self.augmentation_hits: int = 0
        self.augmentation_errors: int = 0
        self.augmentation_time: float = 0.0
        self.index_time: float = 0.0

    @property
    def total_tool_calls(self) -> int:
        return sum(self.tool_calls.values())

    def to_dict(self) -> dict:
        return {
            "tool_calls": dict(self.tool_calls),
            "total_tool_calls": self.total_tool_calls,
            "augmentation_calls": self.augmentation_calls,
            "augmentation_hits": self.augmentation_hits,
            "augmentation_errors": self.augmentation_errors,
            "augmentation_time_seconds": round(self.augmentation_time, 2),
            "index_time_seconds": round(self.index_time, 2),
        }
  
  
  
  
  
