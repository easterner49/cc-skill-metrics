#!/usr/bin/env node
/**
 * skill-metrics.mjs — per-skill & per-agent token & time metrics from a Claude
 * Code transcript.
 *
 * The harness tags every main-transcript turn with `attributionSkill` and
 * records `message.usage` (tokens) + `timestamp`. Subagents get their own
 * transcript per invocation under `<session>/subagents/agent-*.jsonl`, whose
 * turns carry `attributionAgent` (the agent type) + `usage`, alongside a
 * `agent-*.meta.json` with the agent's description. This script segments both
 * into runs and reports turns, tokens, and wall-clock span. No per-skill or
 * per-agent instrumentation is required.
 *
 * Every skill and agent run is reported as an INDEPENDENT FLAT item — no
 * parent/child folding. A skill that invokes other skills or agents (e.g.
 * generator) shows only its OWN orchestration cost; the skills/agents it invokes
 * appear as their own runs (agents labeled `agent:<type>`). This keeps every run
 * visible and makes token totals double-count-free.
 *
 * Usage:
 *   node skill-metrics.mjs [--last] [--json] [--transcript <path>]
 *   node skill-metrics.mjs --history [--json]   # aggregate all logged runs (JSONL log)
 *   node skill-metrics.mjs --hook               # read {transcript_path,cwd} JSON on stdin (Stop hook)
 *
 * Modes:
 *   (default)      Flat breakdown of every skill run in the transcript.
 *   --last         Only the most recent skill run.
 *   --history      Aggregate per-skill stats across all sessions from the
 *                  JSONL log (.claude/skill-metrics.jsonl).
 *   --json         Machine-readable output.
 *   --hook         Stop-hook mode: append each just-finished run to
 *                  .claude/skill-metrics.log (text) and .claude/skill-metrics.jsonl
 *                  (structured), deduped via .claude/.skill-metrics-state, and
 *                  print a one-line summary. A run that keeps accruing turns
 *                  after it was first logged is re-logged (same runId) with
 *                  updated totals; --history keeps only the latest snapshot per
 *                  runId, so multi-turn runs are never undercounted. No-op when
 *                  nothing new finished or grew.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const valOf = (f) => {
	const i = argv.indexOf(f)
	return i >= 0 ? argv[i + 1] : undefined
}

const MAIN = '(main loop)'

function readStdin() {
	try {
		return readFileSync(0, 'utf8')
	} catch {
		return ''
	}
}

/** Derive the transcript dir Claude Code uses for a given cwd. */
function transcriptDirFor(cwd) {
	const slug = cwd.replace(/[/.]/g, '-')
	return join(homedir(), '.claude', 'projects', slug)
}

/** Find the newest .jsonl transcript for a project dir. */
function latestTranscript(dir) {
	if (!existsSync(dir)) return undefined
	const files = readdirSync(dir)
		.filter((f) => f.endsWith('.jsonl'))
		.map((f) => join(dir, f))
	if (!files.length) return undefined
	return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
}

function resolveTranscript(cwdFromHook) {
	const explicit = valOf('--transcript')
	if (explicit) return explicit
	const cwd = cwdFromHook || process.env.CLAUDE_PROJECT_DIR || process.cwd()
	return latestTranscript(transcriptDirFor(cwd))
}

function projectDirFor(cwdFromHook) {
	return process.env.CLAUDE_PROJECT_DIR || cwdFromHook || process.cwd()
}

function blankTokens() {
	return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }
}

function addUsage(acc, u) {
	if (!u) return
	acc.input += u.input_tokens || 0
	acc.output += u.output_tokens || 0
	acc.cacheRead += u.cache_read_input_tokens || 0
	acc.cacheCreate += u.cache_creation_input_tokens || 0
}

// A single skill is split into separate "runs" only when its turns are more
// than this many seconds apart — handles the same skill invoked twice in one
// session, without fragmenting one run on interleaved main-loop tool results.
const RUN_GAP_SECONDS = 600

/**
 * Parse a transcript into flat skill runs.
 *
 * Turns are grouped by `attributionSkill` (main-loop turns ignored), ordered by
 * time, and split into runs wherever consecutive turns are more than
 * RUN_GAP_SECONDS apart. Each run carries its OWN tokens/turns/span. Returns
 * runs sorted by start time so the table reads chronologically.
 */
function parseSegments(path) {
	const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
	const bySkill = new Map()
	for (const line of lines) {
		let d
		try {
			d = JSON.parse(line)
		} catch {
			continue
		}
		const skill = d.attributionSkill || MAIN
		if (skill === MAIN) continue
		if (!bySkill.has(skill)) bySkill.set(skill, [])
		bySkill.get(skill).push({ ts: d.timestamp, uuid: d.uuid, usage: (d.message || {}).usage })
	}

	const runs = []
	for (const [skill, turns] of bySkill) {
		turns.sort((a, b) => Date.parse(a.ts || 0) - Date.parse(b.ts || 0))
		let cur = null
		let prevMs = null
		for (const t of turns) {
			const ms = t.ts ? Date.parse(t.ts) : prevMs
			const gapped = cur && prevMs != null && ms != null && (ms - prevMs) / 1000 > RUN_GAP_SECONDS
			if (!cur || gapped) {
				cur = { skill, turns: 0, firstTs: t.ts, lastTs: t.ts, lastUuid: t.uuid, tokens: blankTokens() }
				runs.push(cur)
			}
			cur.turns += 1
			if (t.ts) {
				if (!cur.firstTs) cur.firstTs = t.ts
				cur.lastTs = t.ts
			}
			cur.lastUuid = t.uuid
			addUsage(cur.tokens, t.usage)
			if (ms != null) prevMs = ms
		}
	}
	runs.push(...parseAgentRuns(path))
	runs.sort((a, b) => Date.parse(a.firstTs || 0) - Date.parse(b.firstTs || 0))
	return runs
}

/**
 * Directory holding one .jsonl per subagent for a given main transcript.
 * Main transcript `/x/<id>.jsonl` → subagents at `/x/<id>/subagents/`.
 */
function subagentsDirFor(transcriptPath) {
	return `${transcriptPath.replace(/\.jsonl$/, '')}/subagents`
}

/**
 * Parse subagent transcripts into flat agent runs — same shape as skill runs.
 *
 * Each `agent-*.jsonl` file is one agent invocation: its assistant turns carry
 * `attributionAgent` (the agent type) + `usage`. The sibling `agent-*.meta.json`
 * supplies a human-readable `description` and the `agentType`. Each file is its
 * own run (no gap-splitting needed), labeled `agent:<type>`.
 */
function parseAgentRuns(path) {
	const dir = subagentsDirFor(path)
	if (!existsSync(dir)) return []
	const runs = []
	for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
		let lines
		try {
			lines = readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean)
		} catch {
			continue
		}
		let agentType
		let firstTs
		let lastTs
		let lastUuid
		let turns = 0
		const tokens = blankTokens()
		for (const line of lines) {
			let d
			try {
				d = JSON.parse(line)
			} catch {
				continue
			}
			if (d.attributionAgent && !agentType) agentType = d.attributionAgent
			const usage = (d.message || {}).usage
			if (usage) {
				turns += 1
				addUsage(tokens, usage)
			}
			if (d.timestamp) {
				if (!firstTs) firstTs = d.timestamp
				lastTs = d.timestamp
			}
			if (d.uuid) lastUuid = d.uuid
		}
		if (!turns) continue

		let desc
		const metaPath = join(dir, file.replace(/\.jsonl$/, '.meta.json'))
		if (existsSync(metaPath)) {
			try {
				const m = JSON.parse(readFileSync(metaPath, 'utf8'))
				desc = m.description
				if (!agentType) agentType = m.agentType
			} catch {
				/* ignore */
			}
		}

		runs.push({
			skill: `agent:${agentType || 'unknown'}`,
			kind: 'agent',
			desc,
			agentFile: file,
			turns,
			firstTs,
			lastTs,
			lastUuid,
			tokens,
		})
	}
	return runs
}

/**
 * Stable dedup identity. Agent runs key off their (unique) file name; skill runs
 * key off skill + start time.
 */
function runId(seg) {
	if (seg.kind === 'agent') return `agent:${seg.agentFile}`
	return `${seg.skill}@${seg.firstTs}`
}

/**
 * Format a stored run key for display: agent keys (`agent:<type>`) render as
 * `agent: <type>`, everything else is a skill and renders as `skill: <name>`.
 */
function labelForKey(key) {
	if (key.startsWith('agent:')) return `agent: ${key.slice('agent:'.length)}`
	return `skill: ${key}`
}

/** Display label: agent runs append their meta description when present. */
function displayName(seg) {
	const base = labelForKey(seg.skill)
	if (seg.kind === 'agent' && seg.desc) return `${base} — ${seg.desc}`
	return base
}

function spanSeconds(seg) {
	if (!seg.firstTs || !seg.lastTs) return 0
	return Math.max(0, (Date.parse(seg.lastTs) - Date.parse(seg.firstTs)) / 1000)
}

function fmtDuration(sec) {
	if (sec < 60) return `${sec.toFixed(0)}s`
	const m = Math.floor(sec / 60)
	const s = Math.round(sec % 60)
	return `${m}m ${s}s`
}

function fmtNum(n) {
	return n.toLocaleString('en-US')
}

function totalIn(t) {
	return t.input + t.cacheRead + t.cacheCreate
}

/** The run that FINISHED most recently (segments are sorted by start time). */
function lastRealSkill(segments) {
	if (!segments.length) return undefined
	return segments.reduce((a, b) => (Date.parse(b.lastTs || 0) >= Date.parse(a.lastTs || 0) ? b : a))
}

/** One-line summary of a single run for the log file / --last. */
function summarizeLine(seg) {
	const cache = seg.tokens.cacheRead + seg.tokens.cacheCreate
	return `${displayName(seg)}: ${fmtNum(seg.tokens.output)} out tok · ${fmtNum(seg.tokens.input)} in tok · ${fmtNum(cache)} cache tok · ${seg.turns} turns · ${fmtDuration(spanSeconds(seg))}`
}

function renderTable(head, rows) {
	const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
	const fmtRow = (r) => r.map((c, i) => c.padEnd(widths[i])).join('  ')
	console.log(fmtRow(head))
	console.log(widths.map((w) => '-'.repeat(w)).join('  '))
	for (const r of rows) console.log(fmtRow(r))
}

function printTable(segments) {
	if (!segments.length) {
		console.log('No skill runs found in this transcript.')
		return
	}
	console.log('Skill & agent metrics (per run)\n')
	const head = ['Skill / Agent', 'Turns', 'Out tok', 'In tok', 'Cache', 'Duration']
	const rows = segments.map((seg) => [
		displayName(seg),
		String(seg.turns),
		fmtNum(seg.tokens.output),
		fmtNum(seg.tokens.input),
		fmtNum(seg.tokens.cacheRead + seg.tokens.cacheCreate),
		fmtDuration(spanSeconds(seg)),
	])
	renderTable(head, rows)
}

/** Structured JSONL record for one logged skill run (flat — role always 'run'). */
function jsonlRecord(seg, ts) {
	return {
		ts,
		runId: runId(seg),
		skill: seg.skill,
		kind: seg.kind || 'skill',
		desc: seg.desc,
		role: 'run',
		turns: seg.turns,
		durationSec: Math.round(spanSeconds(seg)),
		outputTokens: seg.tokens.output,
		inputTokens: totalIn(seg.tokens),
		cacheTokens: seg.tokens.cacheRead + seg.tokens.cacheCreate,
		firstTs: seg.firstTs,
		lastTs: seg.lastTs,
	}
}

/** Aggregate the JSONL log into all-time per-skill stats. */
function printHistory(projectDir, asJson) {
	const jsonlFile = join(projectDir, '.claude', 'skill-metrics.jsonl')
	if (!existsSync(jsonlFile)) {
		console.log(`No history yet (${jsonlFile} not found). Runs are logged as skills finish.`)
		return
	}
	const allRecords = readFileSync(jsonlFile, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l)
			} catch {
				return null
			}
		})
		.filter(Boolean)
		// New records are always 'run'. Legacy records used role 'parent' to store
		// an aggregate of self+children (children logged separately as 'child'); skip
		// those aggregate rows so we don't double-count. Every 'run'/'child' row
		// contributes only its own tokens.
		.filter((r) => r.role !== 'parent')

	// A run that grew after being logged is re-logged with the same runId
	// (upsert) — keep only its latest snapshot. Records without a runId predate
	// upserts and each count as their own run.
	const latest = new Map()
	const standalone = []
	for (const r of allRecords) {
		if (!r.runId) {
			standalone.push(r)
			continue
		}
		const cur = latest.get(r.runId)
		if (!cur || (r.turns || 0) >= (cur.turns || 0)) latest.set(r.runId, r)
	}
	const records = [...standalone, ...latest.values()]

	if (!records.length) {
		console.log('No skill runs logged yet.')
		return
	}

	const bySkill = new Map()
	for (const r of records) {
		if (!bySkill.has(r.skill)) {
			bySkill.set(r.skill, { skill: r.skill, runs: 0, turns: 0, outputTokens: 0, inputTokens: 0, cacheTokens: 0, durationSec: 0, lastTs: '' })
		}
		const s = bySkill.get(r.skill)
		s.runs += 1
		s.turns += r.turns || 0
		s.outputTokens += r.outputTokens || 0
		// Stored inputTokens include cache reads/creates — split them back out so
		// "In tok" means fresh input everywhere (matches the session table).
		s.inputTokens += Math.max(0, (r.inputTokens || 0) - (r.cacheTokens || 0))
		s.cacheTokens += r.cacheTokens || 0
		s.durationSec += r.durationSec || 0
		if ((r.ts || '') > s.lastTs) s.lastTs = r.ts || ''
	}

	const stats = [...bySkill.values()].sort((a, b) => b.outputTokens - a.outputTokens)
	if (asJson) {
		console.log(JSON.stringify(stats, null, 2))
		return
	}

	console.log(`Skill & agent metrics — all-time history (${records.length} runs)\n`)
	const head = ['Skill / Agent', 'Runs', 'Out tok', 'Avg out', 'In tok', 'Cache', 'Turns', 'Total time', 'Avg time', 'Last run']
	const rows = stats.map((s) => [
		labelForKey(s.skill),
		String(s.runs),
		fmtNum(s.outputTokens),
		fmtNum(Math.round(s.outputTokens / s.runs)),
		fmtNum(s.inputTokens),
		fmtNum(s.cacheTokens),
		String(s.turns),
		fmtDuration(s.durationSec),
		fmtDuration(s.durationSec / s.runs),
		s.lastTs ? s.lastTs.slice(0, 16).replace('T', ' ') : '-',
	])
	renderTable(head, rows)
}

function runHook(stdinRaw) {
	let cwd, transcriptPath
	try {
		const j = JSON.parse(stdinRaw || '{}')
		cwd = j.cwd
		transcriptPath = j.transcript_path
	} catch {
		/* ignore */
	}
	const path = transcriptPath || resolveTranscript(cwd)
	if (!path || !existsSync(path)) process.exit(0)

	const segments = parseSegments(path)
	if (!segments.length) process.exit(0)

	const projectDir = projectDirFor(cwd)
	// Ensure .claude/ exists — otherwise the state write silently fails and the
	// same runs get re-announced on every turn.
	try {
		mkdirSync(join(projectDir, '.claude'), { recursive: true })
	} catch {
		/* ignore */
	}
	const stateFile = join(projectDir, '.claude', '.skill-metrics-state')
	const logFile = join(projectDir, '.claude', 'skill-metrics.log')
	const jsonlFile = join(projectDir, '.claude', 'skill-metrics.jsonl')

	// State maps runId → fingerprint of the last-logged snapshot. A run seen for
	// the first time is logged (text line + JSONL + 📊 message); a run that grew
	// since its last snapshot is re-logged to the JSONL only (same runId), so
	// --history always aggregates its final totals instead of a frozen first
	// snapshot. Legacy state (a plain JSON array of IDs) predates runId-tagged
	// records — those runs are never re-logged, since an upsert for them could
	// not be deduped against their untagged record.
	let state = {}
	if (existsSync(stateFile)) {
		try {
			const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
			if (Array.isArray(parsed)) state = Object.fromEntries(parsed.map((id) => [id, { legacy: true }]))
			else if (parsed && typeof parsed === 'object') state = parsed
		} catch {
			/* ignore */
		}
	}

	const ts = new Date().toISOString()
	const lines = []
	const jsonlRecords = []
	for (const seg of segments) {
		const id = runId(seg)
		const prev = state[id]
		const fp = { turns: seg.turns, out: seg.tokens.output, lastTs: seg.lastTs }
		if (!prev) {
			state[id] = fp
			lines.push(summarizeLine(seg))
			jsonlRecords.push(jsonlRecord(seg, ts))
		} else if (!prev.legacy && (prev.turns !== fp.turns || prev.out !== fp.out || prev.lastTs !== fp.lastTs)) {
			state[id] = fp
			jsonlRecords.push(jsonlRecord(seg, ts))
		}
	}
	if (!jsonlRecords.length) process.exit(0)

	try {
		writeFileSync(stateFile, JSON.stringify(state))
	} catch {
		/* ignore */
	}

	try {
		for (const line of lines) appendFileSync(logFile, `${ts}  ${line}\n`)
		for (const rec of jsonlRecords) appendFileSync(jsonlFile, `${JSON.stringify(rec)}\n`)
	} catch {
		/* ignore */
	}

	// Show first-seen runs as a single systemMessage; growth upserts are silent.
	if (lines.length) {
		const summary = lines.map((l) => `📊 ${l}`).join('\n')
		console.log(JSON.stringify({ suppressOutput: true, systemMessage: summary }))
	}
	process.exit(0)
}

// ---- entry ----
if (has('--hook')) {
	runHook(readStdin())
} else if (has('--history')) {
	printHistory(projectDirFor(), has('--json'))
} else {
	const path = resolveTranscript()
	if (!path || !existsSync(path)) {
		console.error('No transcript found. Pass --transcript <path>.')
		process.exit(1)
	}
	const segments = parseSegments(path)
	if (has('--last')) {
		const seg = lastRealSkill(segments)
		if (!seg) {
			console.log('No skill runs found in this transcript.')
			process.exit(0)
		}
		if (has('--json')) console.log(JSON.stringify({ ...seg, durationSec: spanSeconds(seg) }, null, 2))
		else console.log(summarizeLine(seg))
	} else if (has('--json')) {
		console.log(
			JSON.stringify(
				segments.map((s) => ({ ...s, durationSec: spanSeconds(s) })),
				null,
				2,
			),
		)
	} else {
		printTable(segments)
	}
}
