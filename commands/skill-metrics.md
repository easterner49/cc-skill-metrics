---
description: Show per-skill & per-agent token & time metrics — current session or all-time history
allowed-tools: Bash(node:*)
---

# Skill Metrics

Report how many tokens and how much wall-clock time each skill run and subagent
invocation consumed. Reads the Claude Code transcript (which tags every turn
with `attributionSkill` + `usage` + `timestamp`) plus each subagent's own
transcript under `<session>/subagents/` (tagged `attributionAgent`) — no
per-skill or per-agent instrumentation needed.

## Execution

Arguments: `$ARGUMENTS`

1. If arguments contain `history` (or `all`), run:
   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/skill-metrics.mjs" --history
   ```
   This aggregates every logged run across sessions from `.claude/skill-metrics.jsonl`.

2. If arguments contain `last`, run:
   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/skill-metrics.mjs" --last
   ```

   `--last` reports the most recent skill run.

3. Otherwise (default — current session breakdown), run:
   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/skill-metrics.mjs"
   ```

Show the script output to the user verbatim (it is a pre-formatted table or
one-line summary). Do not re-compute or re-format the numbers. If the script
reports no skill runs, say so in one sentence.
