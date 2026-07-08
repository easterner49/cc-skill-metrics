# cc-skill-metrics

Per-skill **and per-agent** token & time metrics for Claude Code — see exactly
what each skill run and subagent invocation costs in tokens, turns, and
wall-clock time.

Claude Code tags every main-transcript turn with `attributionSkill`, `usage`,
and `timestamp`, and gives each subagent its own transcript
(`<session>/subagents/agent-*.jsonl`, tagged `attributionAgent`). This plugin
segments both into runs and reports each one as its own flat item — no
parent/child folding. Agents show up as `agent:<type>` rows (with their meta
description in the per-session view). No instrumentation inside your skills or
agents is required.

## What it does

- **Stop + SessionEnd hooks** — after every turn (and when a session ends, so
  runs interrupted by `/exit` or a crash-free quit still get captured), logs
  any just-finished skill run:
  - human-readable line → `.claude/skill-metrics.log`
  - structured record → `.claude/skill-metrics.jsonl`
  - shows a one-line `📊` summary in the session
  - dedupes via `.claude/.skill-metrics-state`; a run that keeps accruing turns
    after it was first logged is silently re-logged with updated totals (same
    `runId`), and `history` counts only the latest snapshot — so multi-turn
    runs are never undercounted. The `.log` text line and `📊` message show the
    first snapshot; `skill-metrics.jsonl` is the accurate source.
- **`/skill-metrics`** — per-run breakdown of the current session (table with
  turns, output/input/cache tokens, duration — one row per skill or agent run)
- **`/skill-metrics history`** — all-time aggregation across sessions: runs,
  total/avg tokens, total/avg time, last run per skill/agent
- **`/skill-metrics last`** — one-line summary of the most recent run

## Install

The repo is its own marketplace (`.claude-plugin/marketplace.json` at the root):

```bash
claude plugin marketplace add ~/workdir2/cc-skill-metrics   # or the GitHub URL once published
claude plugin install cc-skill-metrics@easterner49
```

## CLI usage (without the slash command)

```bash
node scripts/skill-metrics.mjs                  # current session, per-run table
node scripts/skill-metrics.mjs --last           # most recent skill run
node scripts/skill-metrics.mjs --history        # all-time per-skill aggregation
node scripts/skill-metrics.mjs --json           # machine-readable
node scripts/skill-metrics.mjs --transcript <path>.jsonl
```

## Output example

```
📊 skill: planner: 51,630 out tok · 12,458 in tok · 8,496,000 cache tok · 86 turns · 5m 22s
📊 agent: Explore — Inventory planner skill files: 9,555 out tok · 3,411 in tok · 530,000 cache tok · 19 turns · 2m 5s
```

`in tok` is fresh (uncached) input everywhere — the session table, log lines,
`last`, and `history` all report cache reads/creates as a separate number,
since cached tokens cost roughly 10× less than fresh input.

Every skill and agent run is reported on its own line. When a skill invokes
sub-skills or subagents (e.g. `developer`, `planner`, or an
`Explore` agent inside `generator`), the orchestrator shows only its OWN cost
and each invoked skill/agent appears as a separate run — nothing is hidden or
folded. Agent runs are labeled `agent:<type>` (e.g. `agent:Explore`). Summing
the runs gives the true total with no double-counting.

## How it differs from existing tools

[ccusage](https://github.com/ryoppippi/ccusage),
[Claude-Code-Usage-Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor),
and ccflare report per-session / daily / per-model usage. Claude Code's
built-in `/usage` attributes usage to skills only as percentages. This plugin
is the per-run view: each skill invocation with its own token, turn, and
duration numbers, plus a persistent history log.

## Notes

- Logs are written to the **project's** `.claude/` directory (one history per
  repo). Add `.claude/skill-metrics.log`, `.claude/skill-metrics.jsonl`, and
  `.claude/.skill-metrics-state` to `.gitignore` unless you want to commit them.
- `--history` sums each skill's own `run` records. Legacy `parent` aggregate
  rows (from older versions) are skipped so they don't double-count; every other
  row contributes only its own tokens.
