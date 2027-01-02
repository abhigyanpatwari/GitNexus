#!/bin/bash
# GitNexus CLI tool wrappers for SWE-bench evaluation
#
# These functions call the GitNexus eval-server (HTTP daemon) for near-instant
# tool responses. The eval-server keeps KuzuDB warm in memory.
#
# If the eval-server is not running, falls back to direct CLI commands.
#
# Usage:
#   gitnexus-query "how does authentication work"
#   gitnexus-context "validateUser"
#   gitnexus-impact "AuthService" upstream
#   gitnexus-cypher "MATCH (n:Function) RETURN n.name LIMIT 10"
#   gitnexus-overview

GITNEXUS_EVAL_PORT="${GITNEXUS_EVAL_PORT:-4848}"
GITNEXUS_EVAL_URL="http://127.0.0.1:${GITNEXUS_EVAL_PORT}"

# Print a string as JSON, with quotes around it.
_gitnexus_json_string() {
    local text="$1" code octal char escape
    text="${text//\\/\\\\}"
    text="${text//\"/\\\"}"
    # JSON allows no raw control characters, such as line breaks and tabs.
    for ((code = 1; code < 32; code++)); do
        printf -v octal '%03o' "$code"
        printf -v char "\\$octal"
        printf -v escape '\\u%04x' "$code"
        text=${text//"$char"/$escape}
    done
    printf '"%s"' "$text"
}

_gitnexus_call() {
    local tool="$1"
    shift
    local json_body="$1"

    # Try eval-server first (fastest path — KuzuDB stays warm)
    local result
    result=$(curl -sf -X POST "${GITNEXUS_EVAL_URL}/tool/${tool}" \
        -H "Content-Type: application/json" \
        -d "${json_body}" 2>/dev/null)

    if [ $? -eq 0 ] && [ -n "$result" ]; then
        echo "$result"
        return 0
    fi

    # Fallback: direct CLI (cold start, slower but always works)
    case "$tool" in
        query)
            local q=$(echo "$json_body" | python3 -c "import sys,json; print(json.load(sys.stdin).get('query',''))" 2>/dev/null)
            npx gitnexus query "$q" 2>&1
            ;;
        context)
            local n=$(echo "$json_body" | python3 -c "import sys,json; print(json.load(sys.stdin).get('name',''))" 2>/dev/null)
            npx gitnexus context "$n" 2>&1
            ;;
        impact)
            local t=$(echo "$json_body" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('target',''))" 2>/dev/null)
            local d=$(echo "$json_body" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('direction','upstream'))" 2>/dev/null)
            npx gitnexus impact "$t" --direction "$d" 2>&1
            ;;
        cypher)
            local cq=$(echo "$json_body" | python3 -c "import sys,json; print(json.load(sys.stdin).get('query',''))" 2>/dev/null)
            npx gitnexus cypher "$cq" 2>&1
            ;;
        *)
            echo "Unknown tool: $tool" >&2
            return 1
            ;;
    esac
}

gitnexus-query() {
    local query="$1"
    local task_context="${2:-}"
    local goal="${3:-}"

    if [ -z "$query" ]; then
        echo "Usage: gitnexus-query <query> [task_context] [goal]"
        echo "Search the code knowledge graph for execution flows related to a concept."
        echo ""
        echo "Examples:"
        echo '  gitnexus-query "authentication flow"'
        echo '  gitnexus-query "database connection" "fixing connection pool leak"'
        return 1
    fi

    local args="{\"query\": $(_gitnexus_json_string "$query")"
    [ -n "$task_context" ] && args="$args, \"task_context\": $(_gitnexus_json_string "$task_context")"
    [ -n "$goal" ] && args="$args, \"goal\": $(_gitnexus_json_string "$goal")"
    args="$args}"

    _gitnexus_call query "$args"
}

gitnexus-context() {
    local name="$1"
    local file_path="${2:-}"

    if [ -z "$name" ]; then
        echo "Usage: gitnexus-context <symbol_name> [file_path]"
        echo "Get a 360-degree view of a code symbol: callers, callees, processes, file location."
        echo ""
        echo "Examples:"
        echo '  gitnexus-context "validateUser"'
        echo '  gitnexus-context "AuthService" "src/auth/service.py"'
        return 1
    fi

    local args="{\"name\": $(_gitnexus_json_string "$name")"
    [ -n "$file_path" ] && args="$args, \"file_path\": $(_gitnexus_json_string "$file_path")"
    args="$args}"

    _gitnexus_call context "$args"
}

gitnexus-impact() {
    local target="$1"
    local direction="${2:-upstream}"

    if [ -z "$target" ]; then
        echo "Usage: gitnexus-impact <symbol_name> [upstream|downstream]"
        echo "Analyze the blast radius of changing a code symbol."
        echo ""
        echo "  upstream  = what depends on this (what breaks if you change it)"
        echo "  downstream = what this depends on (what it uses)"
        echo ""
        echo "Examples:"
        echo '  gitnexus-impact "AuthService" upstream'
        echo '  gitnexus-impact "validateUser" downstream'
        return 1
    fi

    _gitnexus_call impact "{\"target\": $(_gitnexus_json_string "$target"), \"direction\": $(_gitnexus_json_string "$direction")}"
}

gitnexus-cypher() {
    local query="$1"

    if [ -z "$query" ]; then
        echo "Usage: gitnexus-cypher <cypher_query>"
        echo "Execute a raw Cypher query against the code knowledge graph."
        echo ""
        echo "Schema: Nodes: File, Function, Class, Method, Interface, Community, Process"
        echo "Edges via CodeRelation.type: CALLS, IMPORTS, EXTENDS, IMPLEMENTS, DEFINES, MEMBER_OF, STEP_IN_PROCESS"
        echo ""
        echo "Examples:"
        echo "  gitnexus-cypher 'MATCH (a)-[:CodeRelation {type: \"CALLS\"}]->(b:Function {name: \"save\"}) RETURN a.name, a.filePath'"
        echo "  gitnexus-cypher 'MATCH (n:Class) RETURN n.name, n.filePath LIMIT 20'"
        return 1
    fi

    _gitnexus_call cypher "{\"query\": $(_gitnexus_json_string "$query")}"
}

gitnexus-overview() {
    echo "=== Code Knowledge Graph Overview ==="
    _gitnexus_call list_repos '{}'
}

# Export functions so they're available in subshells
export -f _gitnexus_json_string 2>/dev/null
export -f _gitnexus_call 2>/dev/null
export -f gitnexus-query 2>/dev/null
export -f gitnexus-context 2>/dev/null
export -f gitnexus-impact 2>/dev/null
export -f gitnexus-cypher 2>/dev/null
export -f gitnexus-overview 2>/dev/null
