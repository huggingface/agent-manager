import { traceActivity } from './trace-activity.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import * as store from './sessions.js';
import { WORKSPACES_DIR, PASSIVE_CLIS, isRemote } from './config.js';
import { remoteDigest } from './remote.js';
import { mark, tracked, PHASE } from './watchdog.js';
// The trace panel reader (bottom of this file) locates its file with the same
// resolver sharing uses. share.js does not import traces.js, so no cycle.
import { findTrace, HARNESS_LABEL } from './share.js';
import { piSessionsRoot, piTraceFiles } from './pi-traces.js';
import { cachedTrace, traceRevision } from './trace-revision.js';
import { outputHash } from './output-id.js';
import { codeModeUses, codeModeResults, patchFiles, stripDataUrls } from './codex-code-mode.js';
import { STEP, STATUS, readAgySteps, readAgyStep, listAgyConversations, agyConversationPath, agyConversationExists, agyChangeKey, stepInFlight } from './antigravity.js';
import { embeddedImage, imageBlock, readImageRef, readImageRefWith } from './trace-images.js';

// Workspace-wide trace analytics: parse every Claude transcript and Codex
// rollout on the Space into per-conversation stats (turns, tool calls, web
// searches, tokens), attribute them to Agent Manager sessions where possible
// (Claude: transcript filename == sessionUuid; Codex: pinned codexSessionId),
// and aggregate the rest as "other".
//
// Parsing is memoized per file by (mtime, size), so repeat calls only re-read
// files that actually changed — important on the bucket mount.

const fileCache = new Map(); // path -> { key, parsed: { stats, digest } }
// Parsing is synchronous CPU; between files we hand the event loop back so a
// cold build (boot warmup after a rebuild) doesn't freeze every request for
// minutes. Worst blocking stretch becomes one file (~1s), not the whole scan.
const yieldLoop = () => new Promise((r) => setImmediate(r));
let resultMemo = { ts: 0, val: null };
const TTL = 400; // Overview polls at ~1Hz; per-file mtime caching keeps re-scans cheap

function emptyStats() {
  return { turns: 0, prompts: 0, toolCalls: 0, tools: {}, web: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, firstTs: 0, lastTs: 0, files: 0 };
}

function addTs(st, iso) {
  const t = Date.parse(iso);
  if (!t) return;
  if (!st.firstTs || t < st.firstTs) st.firstTs = t;
  if (t > st.lastTs) st.lastTs = t;
}

function mergeInto(a, b) {
  a.turns += b.turns; a.prompts += b.prompts; a.toolCalls += b.toolCalls; a.web += b.web;
  a.tokensIn += b.tokensIn; a.tokensOut += b.tokensOut; a.cacheRead += b.cacheRead; a.files += b.files;
  for (const [k, v] of Object.entries(b.tools)) a.tools[k] = (a.tools[k] || 0) + v;
  if (b.firstTs && (!a.firstTs || b.firstTs < a.firstTs)) a.firstTs = b.firstTs;
  if (b.lastTs > a.lastTs) a.lastTs = b.lastTs;
}

// ---------- "since your last prompt" digest (for the Overview cards) ----------
// Built in the same parse pass: every real user prompt resets the segment, so
// whatever accumulated by EOF is the activity since the last thing you said.
function emptyDigest() {
  return { lastPromptText: '', lastPromptRaw: '', lastPromptTs: 0, lastAssistantText: '', lastAssistantMd: '', lastAssistantTs: 0, lastAnswerTs: 0, sinceTurns: 0, sinceToolCalls: 0, sinceTools: {}, sinceFiles: [], sinceTokens: 0, running: false, turnsLog: [], outSeq: 0, outHash: '', outClipped: false, outFresh: false, outKey: null };
}

// ---------- which reply is this? (the Overview's unread cursor) ----------
//
// `outSeq`/`outHash` name the newest piece of human-facing assistant output, so
// the Overview can ask "has the operator seen THIS?" instead of "is there
// something newer than a timestamp?".
//
// Both halves are load-bearing:
//
//   seq  — how many distinct outputs this transcript has produced. Two replies
//          with identical text, or the same timestamp, are still different
//          replies, and only a counter separates them.
//   hash — of the FULL text, not the 280-char card clip. A streaming answer
//          that grows past the clip would otherwise look unchanged, and the
//          operator has been shown something new.
//
// Deliberately NOT the file's revision: that moves for tool calls, token
// counts and status records, none of which are anything to read.
//
const clip = (s, n = 280) => { const t = (s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// Markdown-preserving variant (keeps newlines) for the expandable card view.
const clipRaw = (s, n = 6000) => { const t = (s || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// turnsLog: the model's intermediate turns WITHIN the current request (newest
// first) so the Overview can page through them. Each new assistant text pushes
// the previous one into the log; a new user prompt clears it.
const MAX_TURNS_LOG = 24;
function digestPrompt(d, text, ts) {
  d.lastPromptText = clip(text); d.lastPromptRaw = clipRaw(text); d.lastPromptTs = Date.parse(ts) || 0;
  d.sinceTurns = 0; d.sinceToolCalls = 0; d.sinceTools = {}; d.sinceFiles = []; d.sinceTokens = 0;
  d.turnsLog = []; // arrows only walk the current request's turns
  // The previous answer belongs to the previous prompt — never show it as "LAST".
  d.lastAssistantText = ''; d.lastAssistantMd = ''; d.lastAssistantTs = 0;
  // outSeq/outHash are NOT cleared here. They name the newest reply this
  // transcript has produced, and typing at an agent is not reading what it
  // last said — clearing them would quietly mark an unseen answer as seen the
  // moment the operator sent the next prompt.
  //
  // What a prompt DOES do is end the current reply. Whatever the agent says
  // next is a new one even if it says exactly the same words, which is the only
  // way to tell "ask again, get the same answer" apart from a record repeated.
  d.outFresh = true;
}
// `key` is the harness's own identity for this assistant message, where it has
// one. Claude does (`message.id`), and it is the only thing that can tell two
// replies apart when they say the same words — the case the text comparison
// below gets wrong. Harnesses that mirror one message across several record
// types with no shared id (codex writes agent_message and task_complete) pass
// none, and fall back to that comparison.
function digestAssistant(d, text, ts, key) {
  const clipped = clip(text);
  // Same text again (codex mirrors agent_message/response_item/task_complete):
  // refresh metadata only, don't log a phantom turn.
  if (clipped !== d.lastAssistantText) {
    if (d.lastAssistantText) {
      d.turnsLog.unshift({ answer: d.lastAssistantText, answerMd: d.lastAssistantMd, ts: d.lastAssistantTs });
      if (d.turnsLog.length > MAX_TURNS_LOG) d.turnsLog.pop();
    }
    d.lastAssistantText = clipped;
  }
  // Off the FULL text, before any clipping, and before the mirror check above —
  // which compares clipped text and so cannot tell a grown streaming answer
  // from the same one twice.
  const hash = outputHash(text);
  // A different message is a different reply, whatever it says. With an id from
  // the harness that is a fact, not an inference — two `msg-1: "Done."` and
  // `msg-3: "Done."` records are two replies, and the operator who read the
  // first has not read the second.
  //
  // Without an id, the fallback: a prompt in between makes this new, and
  // otherwise only changed text does. That still cannot separate an agent
  // repeating itself verbatim mid-turn from the mirrored records such harnesses
  // write, and collapsing those stays the safe direction — the alternative
  // marks a session unread every time it finishes a turn. The limitation is now
  // confined to harnesses that give us nothing to tell the two apart.
  const fresh = key !== undefined && key !== null
    ? key !== d.outKey
    : (hash !== d.outHash || d.outFresh);
  if (fresh) {
    d.outSeq += 1;
  }
  if (fresh || hash !== d.outHash) d.lastAnswerTs = Date.parse(ts) || d.lastAnswerTs;
  // A revision of the SAME message (a second text block, a streaming answer
  // that grew) keeps its sequence and changes its hash, which is a new version
  // to be seen without being a new reply.
  d.outHash = hash;
  if (key !== undefined && key !== null) d.outKey = key;
  d.outFresh = false;
  // Whether the card's copy of this answer is the whole answer. A reply longer
  // than clipRaw's cap is shown with its tail cut off, and the Overview must
  // not record the omitted part as read — the reader, which serves the trace
  // itself, is where that reply can actually be finished.
  d.outClipped = clipRaw(text).length < String(text || '').trim().length;
  d.lastAssistantMd = clipRaw(text);
  d.lastAssistantTs = Date.parse(ts) || d.lastAssistantTs;
}
function digestTool(d, name, file) {
  d.sinceToolCalls++;
  d.sinceTools[name] = (d.sinceTools[name] || 0) + 1;
  if (file && !d.sinceFiles.includes(file) && d.sinceFiles.length < 12) d.sinceFiles.push(file);
}

// ---------- Claude transcripts (CLAUDE_CONFIG_DIR/projects/**/<uuid>.jsonl) ----------
// Multi-block assistant messages repeat the same message.id AND usage across
// several lines — dedupe both turns/usage (by message id) and tool_use blocks
// (by block id) or everything double-counts.
// Claude Code wraps pasted text in `<pasted_content id="…">…</pasted_content
// id="…">`. Unlike the envelopes above this is the OPERATOR'S OWN TEXT, so it
// is unwrapped and shown rather than filtered out.
//
// Left in, it breaks two things. The closing tag carries an `id` attribute,
// which is not valid HTML, so the markdown renderer prints it literally while
// swallowing the opening tag as an unknown element — a stray
// `</pasted_content id="df85">` with nothing that opened it. (It only surfaces
// when the tag follows a block the renderer has already closed, such as the
// `Attached files:` list, which is why it tracks with pastes and attachments.)
// And the reader's optimistic echo retires itself by checking whether the text
// that came back starts with the text it sent; a wrapper defeats that, leaving
// the sent prompt on screen beside the copy from the transcript. That is the
// duplicate the operator reported, wrapped copy first and clean copy second.
//
// The id is matched by backreference so only a genuine pair is removed: a
// prompt that merely mentions the tag — this comment's own subject — survives.
const unwrapPasted = (t) => String(t == null ? '' : t)
  .replace(/<pasted_content\s+id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content\s+id="\1">/g, '$2');

function parseClaude(txt, dg = emptyDigest()) {
  const st = emptyStats();
  st.files = 1;
  const seenMsg = new Set();
  const seenTool = new Set();
  for (const line of txt.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.timestamp) addTs(st, j.timestamp);
    if (j.type === 'assistant' && j.message) {
      const m = j.message;
      const id = m.id || `${j.uuid || Math.random()}`;
      if (!seenMsg.has(id)) {
        seenMsg.add(id);
        st.turns++;
        dg.sinceTurns++;
        const u = m.usage;
        if (u) {
          st.tokensIn += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          st.cacheRead += u.cache_read_input_tokens || 0;
          st.tokensOut += u.output_tokens || 0;
          dg.sinceTokens += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
          const w = u.server_tool_use;
          if (w) st.web += (w.web_search_requests || 0) + (w.web_fetch_requests || 0);
        }
      }
      if (Array.isArray(m.content)) {
        for (const c of m.content) {
          if (!c) continue;
          if (c.type === 'tool_use' && !seenTool.has(c.id)) {
            seenTool.add(c.id);
            st.toolCalls++;
            const name = c.name || 'tool';
            st.tools[name] = (st.tools[name] || 0) + 1;
            if (/^web(search|fetch)$/i.test(name)) st.web++;
            const file = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name) && c.input && c.input.file_path;
            digestTool(dg, name, file || null);
          } else if (c.type === 'text' && c.text && c.text.trim()) {
            digestAssistant(dg, c.text, j.timestamp, id);
          }
        }
      }
    } else if (j.type === 'user' && !j.toolUseResult && !j.isMeta && !j.sourceToolUseID && !j.isCompactSummary) {
      // isMeta/sourceToolUseID mark harness-injected "user" lines (skill
      // payloads, attached context) — not something the operator typed. Nor is
      // isCompactSummary, the continuation summary written after a compaction.
      st.prompts++;
      const mc = j.message && j.message.content;
      const text = typeof mc === 'string' ? mc
        : Array.isArray(mc) ? mc.filter((c) => c && c.type === 'text').map((c) => c.text).join(' ') : '';
      // Skip harness noise (slash-command wrappers, attachments, interrupt
      // markers) as "prompts".
      // A pasted prompt opens with `<pasted_content …>`, so the `<` test below
      // dropped the operator's own text and left the Overview card showing the
      // prompt BEFORE it as the latest one.
      //
      // Testing the raw text is not the answer here the way it is in the
      // normalizer: this test is a broad "looks like a tag", which `<pasted_
      // content …>` trips by construction. The wrapper is itself the proof that
      // the harness is quoting the operator, so a wrapped prompt skips the
      // heuristic rather than being measured by it — otherwise someone pasting
      // a `<system-reminder>` to ask about it loses the prompt here too.
      const unwrapped = unwrapPasted(text);
      const wasWrapped = unwrapped !== text;
      const t = unwrapped.trim();
      if (t && (wasWrapped || (!t.startsWith('<') && !t.startsWith('[Request interrupted')))) {
        digestPrompt(dg, unwrapped, j.timestamp);
      }
    }
  }
  return { stats: st, digest: dg };
}

// ---------- Codex rollouts (CODEX_HOME/sessions/**/rollout-*-<uuid>.jsonl) ----------
// Codex "code mode" wraps every tool call in one `exec` script (codex-code-mode.js).
const isCodeModeExec = (p) => p.type === 'custom_tool_call' && p.name === 'exec' && typeof p.input === 'string';
const isCodeModeOutput = (p) => Array.isArray(p.output) && p.output.length > 0 && p.output[0] !== null
  && typeof p.output[0] === 'object' && typeof p.output[0].text === 'string' && p.output[0].text.startsWith('Script ');
// Reading a script must never take the trace parse down with it: anything it
// cannot read is a script.
const codeModeUsesSafe = (code) => { try { return codeModeUses(code); } catch { return null; } };
const scriptUse = (id, code) => {
  let text = '{"description":"Ran a script"}';
  try { text = JSON.stringify({ description: 'Ran a script', code: stripDataUrls(code) }); } catch { /* keep the label */ }
  return { type: 'tool_use', id, name: 'script', ...capText(text) };
};
const codexText = (p) => (Array.isArray(p.content) ? p.content.map((c) => (c && c.text) || '').join(' ') : '');

function parseCodex(txt, dg = emptyDigest()) {
  const st = emptyStats();
  st.files = 1;
  let tok = null; // token_count events are cumulative per run — keep the last
  let tokAtPrompt = 0; // cumulative total when you last prompted (for sinceTokens)
  for (const line of txt.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.timestamp) addTs(st, j.timestamp);
    const p = j.payload || {};
    if (j.type === 'session_meta') {
      if (p.cwd) st.cwd = p.cwd; // for cwd-fallback attribution
      // Codex >=0.142 spawns internal "guardian" safety-judge subagents whose
      // rollouts share the session's cwd. They aren't the user's conversation —
      // flag them so build() skips attribution (they'd otherwise pollute or
      // blank out the Overview digest).
      if (p.thread_source === 'subagent' || (p.source && p.source.subagent)) st.subagent = true;
    }
    if (j.type === 'response_item') {
      switch (p.type) {
        case 'message':
          if (p.role === 'assistant') {
            st.turns++;
            dg.sinceTurns++;
            const t = codexText(p);
            if (t.trim()) digestAssistant(dg, t, j.timestamp);
          } else if (p.role === 'user') {
            st.prompts++;
            const t = codexText(p);
            // Codex wraps environment/instructions as user items — skip those.
            if (t.trim() && !t.trim().startsWith('<') && !t.trim().startsWith('# AGENTS.md instructions')) {
              digestPrompt(dg, t, j.timestamp);
              tokAtPrompt = tok ? (tok.total_tokens || 0) : 0;
            }
          }
          break;
        case 'function_call':
        case 'custom_tool_call':
        case 'local_shell_call': {
          // Code mode: one `exec` script calling several tools. Count the tools
          // it called, the way the classic format would have recorded them.
          let list = null;
          if (isCodeModeExec(p)) {
            const uses = codeModeUsesSafe(p.input);
            list = uses ? uses.map((u) => ({ name: u.name, file: u.file })) : [{ name: 'exec', file: null }];
          } else {
            const name = p.name || p.type;
            const args = p.arguments ?? p.input;
            // apply_patch arguments carry the touched files in the patch header
            list = [{ name, file: name === 'apply_patch' && typeof args === 'string' ? patchFiles(args)[0] || null : null }];
          }
          for (const { name, file } of list) {
            st.toolCalls++;
            st.tools[name] = (Object.hasOwn(st.tools, name) ? st.tools[name] : 0) + 1;
            digestTool(dg, name, file);
          }
          break;
        }
        case 'web_search_call':
          st.web++;
          st.toolCalls++;
          st.tools.web_search = (st.tools.web_search || 0) + 1;
          digestTool(dg, 'web_search', null);
          break;
        default:
      }
    } else if (j.type === 'event_msg') {
      // Task lifecycle: Codex runs one task per user prompt, made of several
      // model turns. task_started/task_complete bracket it — that (not "an
      // assistant message appeared") is the real running/done signal, and
      // task_complete carries the authoritative final answer.
      switch (p.type) {
        case 'token_count':
          if (p.info && p.info.total_token_usage) tok = p.info.total_token_usage;
          break;
        case 'task_started':
          dg.running = true;
          break;
        case 'agent_message':
          if (p.message) digestAssistant(dg, p.message, j.timestamp); // live progress text
          break;
        case 'task_complete':
          dg.running = false;
          if (p.last_agent_message) digestAssistant(dg, p.last_agent_message, j.timestamp);
          break;
        default:
      }
    }
  }
  if (tok) {
    const cached = tok.cached_input_tokens || 0;
    st.tokensIn = Math.max(0, (tok.input_tokens || 0) - cached); // align with Claude: fresh input only
    st.cacheRead = cached;
    st.tokensOut = tok.output_tokens || 0;
    dg.sinceTokens = Math.max(0, (tok.total_tokens || 0) - tokAtPrompt);
  }
  return { stats: st, digest: dg };
}

// ---------- OpenClaw sessions (~/.openclaw/agents/*/sessions/<uuid>.jsonl) ----------
// Line shape: { type: 'message', timestamp, message: { role, content: [{type:'text',text}],
// usage: { input, output, cacheRead, ... } } } — other line types are metadata.
const ocText = (m) => Array.isArray(m.content)
  ? m.content.filter((c) => c && c.type === 'text' && c.text).map((c) => c.text).join(' ')
  : (typeof m.content === 'string' ? m.content : '');

function parseOpenClaw(txt, pi = false) {
  const st = emptyStats();
  const dg = emptyDigest();
  st.files = 1;
  for (const line of txt.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.timestamp) addTs(st, j.timestamp);
    if (pi && j.type === 'session' && j.cwd) st.cwd = j.cwd;
    if (j.type !== 'message' || !j.message) continue;
    const m = j.message;
    const text = ocText(m);
    if (m.role === 'user') {
      if (pi) dg.running = true;
      st.prompts++;
      if (text.trim() && !text.trim().startsWith('<')) digestPrompt(dg, text, j.timestamp);
    } else if (m.role === 'assistant') {
      if (pi && m.stopReason) dg.running = m.stopReason === 'toolUse';
      st.turns++;
      dg.sinceTurns++;
      if (text.trim()) digestAssistant(dg, text, j.timestamp);
      const u = m.usage;
      if (u) {
        const cached = u.cacheRead || 0;
        st.tokensIn += pi ? (u.input || 0) + (u.cacheWrite || 0) : Math.max(0, (u.input || 0) - cached);
        st.cacheRead += cached;
        st.tokensOut += u.output || 0;
        dg.sinceTokens += (u.input || 0) + (pi ? (u.cacheWrite || 0) : 0) + (u.output || 0);
      }
      if (Array.isArray(m.content)) {
        for (const cb of m.content) {
          if (cb && typeof cb.type === 'string' && /tool/i.test(cb.type)) {
            st.toolCalls++;
            const name = cb.name || cb.toolName || 'tool';
            st.tools[name] = (st.tools[name] || 0) + 1;
            digestTool(dg, name, pi ? (cb.arguments?.path || cb.arguments?.file_path || null) : null);
          }
        }
      }
    }
  }
  return { stats: st, digest: dg };
}

// pi uses the same v3 records, but its input excludes cache reads.
function parsePi(txt) { return parseOpenClaw(txt, true); }
const piRoot = piSessionsRoot;
function piFiles() { return memoList('pi', piTraceFiles); }

function openclawFiles() {
  return memoList('openclaw', openclawFilesUncached);
}
async function openclawFilesUncached() {
  const root = path.join(process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME || '', '.openclaw'), 'agents');
  const out = [];
  let agents = [];
  try { agents = await fsp.readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const a of agents) {
    if (!a.isDirectory()) continue;
    const dir = path.join(root, a.name, 'sessions');
    let files = [];
    try { files = await fsp.readdir(dir); } catch { continue; }
    for (const f of files) {
      if (f.endsWith('.jsonl') && !f.includes('.trajectory')) out.push(path.join(dir, f));
    }
  }
  return out;
}

// ---------- fx sessions (~/.fx/sessions/<id>/events.jsonl) ----------
// fx commits a whole exchange at once: ONE `history_turn_committed` event holds
// both the prompt (payload.turn.user.text) and the final answer
// (payload.turn.assistant). Nothing durable is written mid-turn except
// `recovery_checkpoint_set`, a crash-recovery snapshot that carries the prompt
// and only PARTIAL assistant text — so the prompt is taken from whichever came
// last, and the answer only ever from a committed turn.
//
// Token totals on a committed event are cumulative for the session (fx assigns
// them, it doesn't add), so the last one wins — same shape as Codex's
// token_count.

// Text is normally a JSON string, but fx's durable-byte codec encodes invalid
// UTF-8 as {encoding:'base64', data:'…'}. Decode that instead of rendering
// "[object Object]" into the Overview.
// Same, but for values that are not necessarily text: anything structured is
// handed on untouched so capText can render it as JSON rather than blanking it.
function fxValue(v) {
  if (v && typeof v === 'object' && v.encoding === 'base64') return fxText(v);
  return v;
}

function fxText(v) {
  if (typeof v === 'string') return v;
  if (v && v.encoding === 'base64' && typeof v.data === 'string') {
    try { return Buffer.from(v.data, 'base64').toString('utf8'); } catch { return ''; }
  }
  return '';
}

function parseFx(txt) {
  const st = emptyStats();
  const dg = emptyDigest();
  st.files = 1;
  let tokIn = 0;
  let tokOut = 0;
  let tokAtPrompt = 0; // cumulative total BEFORE the current turn (for sinceTokens)
  let openTurn = null; // turn_id of the turn a checkpoint has already announced
  for (const line of txt.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    // Epoch ms on every envelope; the digest helpers speak Date.parse.
    const ts = j.timestamp_ms ? new Date(j.timestamp_ms).toISOString() : '';
    if (ts) addTs(st, ts);
    const p = j.payload || {};
    switch (j.kind) {
      case 'session_started':
      case 'workspace_rebound':
        // The CURRENT binding, for cwd-fallback attribution.
        // origin_workspace_root records where the session began and does not
        // move when it is rebound, so it is the wrong field to match on.
        if (p.workspace_root) st.cwd = p.workspace_root;
        break;
      case 'recovery_checkpoint_set': {
        // A turn is in flight. Show what was asked; its assistant_source is
        // mid-stream text, never a final answer.
        const c = p.checkpoint || {};
        const prompt = fxText(c.user && c.user.text);
        if (prompt.trim() && c.turn_id !== openTurn) {
          openTurn = c.turn_id;
          digestPrompt(dg, prompt, ts);
          tokAtPrompt = tokIn + tokOut;
        }
        dg.running = true;
        break;
      }
      case 'recovery_checkpoint_cleared':
        // The turn ended WITHOUT committing — abandoned or failed. Without this
        // the pane would read as running forever, since no commit ever arrives
        // to turn it off. The prompt stands: it was still asked.
        dg.running = false;
        break;
      case 'history_turn_committed': {
        const turn = p.turn || {};
        dg.running = false;
        // Totals are cumulative for the session and ride EVERY commit, including
        // a compaction marker. Read them before the turn shape decides whether
        // there is a prompt to show, or a compacted session under-reports its
        // tokens until the next ordinary turn.
        const before = tokIn + tokOut;
        if (typeof p.total_input_tokens === 'number') tokIn = p.total_input_tokens;
        if (typeof p.total_output_tokens === 'number') tokOut = p.total_output_tokens;
        // compacted_summary is a context-compaction marker with no user turn.
        if (!turn.user) break;
        const prompt = fxText(turn.user.text);
        if (prompt.trim()) {
          st.prompts++;
          // Re-anchor the segment even when a checkpoint already announced this
          // prompt — it is the same turn, so nothing is lost, and turns that
          // never wrote a checkpoint still reset their counters here.
          digestPrompt(dg, prompt, ts);
          tokAtPrompt = before;
        }
        st.turns++;
        dg.sinceTurns++;
        // Only an `assistant` turn carries a completed answer. `interrupted` and
        // `background_command` may hold partial text, which is not one.
        if (turn.kind === 'assistant') {
          const answer = fxText(turn.assistant);
          if (answer.trim()) digestAssistant(dg, answer, ts);
        }
        const ex = turn.execution || {};
        for (const step of Array.isArray(ex.tool_steps) ? ex.tool_steps : []) {
          for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
            const name = fxText(call && call.name) || 'tool';
            st.toolCalls++;
            st.tools[name] = (st.tools[name] || 0) + 1;
            if (/^web[_-]?(search|fetch)$/i.test(name)) st.web++;
            digestTool(dg, name, null);
          }
        }
        // fx records the files a turn touched as first-class evidence, so the
        // digest doesn't have to guess them out of tool arguments.
        for (const f of Array.isArray(ex.files) ? ex.files : []) {
          const file = fxText(f && f.path);
          if (file && !dg.sinceFiles.includes(file) && dg.sinceFiles.length < 12) dg.sinceFiles.push(file);
        }
        break;
      }
      default:
    }
  }
  st.tokensIn = tokIn;
  st.tokensOut = tokOut;
  dg.sinceTokens = Math.max(0, tokIn + tokOut - tokAtPrompt);
  return { stats: st, digest: dg };
}

// ---------- opencode (SQLite: ~/.local/share/opencode/opencode.db) ----------
// v1.x keeps conversations in SQLite (session/message/part with JSON payloads).
// Read-only via node:sqlite (node >= 22.5; degrades to "no digest" elsewhere).
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older node: skip opencode */ }

function opencodeDbPath() {
  const xdgData = process.env.XDG_DATA_HOME || path.join(process.env.HOME || '', '.local', 'share');
  return path.join(xdgData, 'opencode', 'opencode.db');
}

// The compaction agent's summary: `summary: true` on the assistant message, run
// in mode/agent 'compaction'. It is context for the model, not a reply.
// (A USER message's `summary` is an object of diffs — hence the role check.)
const isOpencodeSummary = (md) => md.role === 'assistant' && (md.summary === true || md.mode === 'compaction');
// The same test in SQL. `instr` first: almost no row mentions compaction, and
// it spares those rows the JSON parse.
const NOT_SUMMARY = "(instr(data,'compaction') = 0 or (coalesce(json_extract(data,'$.mode'),'') != 'compaction' and coalesce(json_extract(data,'$.summary'),0) != 1))";

// What one message's parts amount to, read the same way by the reader and the
// digest: its FULL text (before any display cap, so two long prompts that
// share a prefix stay different), whether it is a compaction record, whether
// every text part is opencode's own "carry on" note, and whether it is empty
// (the turn an overflow cut off has no parts at all).
function opencodeShape(pds) {
  let compaction = null; let content = false; let notes = true; const said = []; const other = [];
  for (const pd of pds) {
    if (pd.type === 'compaction') compaction = pd;
    else if (pd.type === 'text' && pd.text?.trim()) {
      said.push(pd.text); content = true;
      if (!pd.metadata?.compaction_continue) notes = false;
    } else if (pd.type === 'tool' || (pd.type === 'reasoning' && (pd.text || pd.reasoning))) content = true;
    else if (pd.type !== 'text' && pd.type !== 'step-start' && pd.type !== 'step-finish') {
      // An attachment (file/image: mime, filename, url — a data URL carries
      // the bytes) or any other part: kept whole, minus what names the record.
      const { id, sessionID, messageID, time, ...rest } = pd;
      other.push(rest);
    }
  }
  return {
    compaction, text: said.join('\n').trim(), continueNote: said.length > 0 && notes,
    // Two prompts with the same words and different images are different prompts.
    attachments: other.length ? JSON.stringify(other) : '',
    empty: !compaction && !content,
  };
}

// One pass over a conversation, message by message, saying what each one is:
//   'compaction' a compaction record (a user message holding a compaction part)
//   'summary'    the compaction agent's summary
//   'empty'      no content (the turn an overflow cut off)
//   'resume'     the user message opencode writes ITSELF to carry on the turn
//   'prompt'     a user message the operator sent
//   'step'       anything else the assistant did
// A resume only follows an AUTOMATIC compaction whose summary COMPLETED (finish
// 'stop', text, no error), with nothing but empty messages since, and is the
// last prompt replayed verbatim (full text, before any display cap, and the
// same attachments) or
// opencode's flagged "carry on" note. After a manual /compact, or a summary
// that failed, the next message is the operator's — even a repeat.
//
// The reader and the digest both drive this, so they agree on any chain of
// compactions. `shape` is a function: the digest only reads an assistant
// message's parts when the answer depends on them.
function opencodeTurns() {
  let pending = null;   // { auto, summarized } since a compaction record
  let lastPrompt = null;
  const see = (md, shape) => {
    if (isOpencodeSummary(md)) {
      if (pending) {
        const sh = shape();
        pending.summarized = md.finish === 'stop' && !md.error && sh.text !== '';
      }
      return 'summary';
    }
    if (md.role !== 'user' && !pending) return 'step';
    const sh = shape();
    if (md.role === 'user' && sh.compaction) {
      pending = { auto: sh.compaction.auto === true, summarized: false };
      return 'compaction';
    }
    if (sh.empty) return 'empty';
    if (md.role !== 'user') { pending = null; return 'step'; }
    const resumes = !!pending && pending.auto && pending.summarized
      && (sh.continueNote || (lastPrompt !== null && sh.text === lastPrompt.text && sh.attachments === lastPrompt.attachments));
    pending = null;
    if (resumes) return 'resume';
    lastPrompt = { text: sh.text, attachments: sh.attachments };
    return 'prompt';
  };
  see.pending = () => !!pending;
  return see;
}

const parseJson = (t) => { try { return JSON.parse(t || '{}') || {}; } catch { return {}; } };

// The digest's view of the same walk: which user messages are not prompts, and
// the last one that is. It visits every user row and every row that mentions
// a compaction — no lookback limit, so a chain of any length agrees with the
// reader — reading their parts in one batched query. The assistant work in
// between can only matter while a compaction is pending (an empty cut-off turn
// must not end it, a real step must), so only those gaps are read, and they are
// almost always empty. The answer is kept per session until the session row,
// its message count/last time or its part count changes.
const ocWalkMemo = new Map(); // sessionId -> { key, value }
function opencodeWalk(db, q, s, dbPath) {
  const k = q.key.get(s.id, s.id);
  const key = `${dbPath}:${s.time_updated}:${k.n}:${k.t}:${k.p}`;
  const hit = ocWalkMemo.get(s.id);
  if (hit && hit.key === key) return hit.value;
  const rows = q.rows.all(s.id);
  const parts = new Map(rows.map((m) => [m.id, []]));
  for (const r of q.partsIn.all(JSON.stringify(rows.map((m) => m.id)))) parts.get(r.message_id)?.push(parseJson(r.data));
  // No compaction record at all (most sessions): every user message is a prompt.
  const compacted = rows.some((m) => parts.get(m.id).some((pd) => pd.type === 'compaction'));
  const mdOf = (m) => ({ role: m.role, mode: m.mode, summary: m.summary === 1 ? true : undefined, finish: m.finish, error: m.err ? true : undefined });
  const partsOf = (id) => q.one.all(id).map((r) => parseJson(r.data));
  const see = opencodeTurns();
  const value = { users: 0, skipped: 0, last: null };
  let prev = null;
  for (const m of rows) {
    if (compacted && prev !== null && see.pending()) {
      for (const g of q.between.all(s.id, prev, m.time_created)) see(mdOf(g), () => opencodeShape(partsOf(g.id)));
    }
    prev = m.time_created;
    const kind = compacted ? see(mdOf(m), () => opencodeShape(parts.get(m.id))) : 'prompt';
    if (m.role !== 'user') continue;
    value.users++;
    if (kind === 'compaction' || kind === 'resume') value.skipped++;
    else value.last = { id: m.id, time_created: m.time_created };
  }
  if (ocWalkMemo.size > 2000) ocWalkMemo.clear();
  ocWalkMemo.set(s.id, { key, value });
  return value;
}

// WAL mode appends to <db>-wal without touching the main file's mtime — the
// change key and the hot-file check must look at both.
function dbChangeKey(p) {
  let m;
  try { m = fs.statSync(p); } catch { return null; }
  let w = null;
  try { w = fs.statSync(`${p}-wal`); } catch {}
  return {
    key: `${m.mtimeMs}:${m.size}:${w?.mtimeMs || 0}:${w?.size || 0}`,
    hotMs: Math.max(m.mtimeMs, w?.mtimeMs || 0),
  };
}

let ocMemo = { key: '', rows: [] };

function readOpencode() {
  if (!DatabaseSync) return [];
  const p = opencodeDbPath();
  const ck = dbChangeKey(p);
  if (!ck) return [];
  if (ocMemo.key === ck.key) return ocMemo.rows;
  // actively written db on the FUSE mount: serve the previous read (first read allowed)
  if (ocMemo.key && Date.now() - ck.hotMs < 8_000) return ocMemo.rows;
  const key = ck.key;
  let db;
  // Synchronous DB read — the historically wedge-prone spot. Breadcrumb it so a
  // stall while it runs is attributed (see watchdog.js).
  const ocPhase = mark(PHASE.readOpencode);
  try { db = new DatabaseSync(p, { readOnly: true }); } catch { mark(ocPhase); return ocMemo.rows; }
  const rows = [];
  try {
    const sessions = db.prepare('select * from session').all();
    // Only a summary row needs more than its role, and every summary row
    // mentions 'compaction': the rest skip the other JSON lookups.
    const walkCols = `id, time_created, role, case when c then json_extract(data,'$.mode') end mode,
      case when c then json_extract(data,'$.summary') end summary, case when c then json_extract(data,'$.finish') end finish,
      case when c then json_extract(data,'$.error') is not null end err`;
    const walkFrom = "select id, time_created, data, json_extract(data,'$.role') role, instr(data,'compaction') > 0 c from message where session_id = ?";
    const qWalk = {
      key: db.prepare('select count(*) n, max(time_created) t, (select count(*) from part where session_id = ?) p from message where session_id = ?'),
      rows: db.prepare(`select ${walkCols} from (${walkFrom}) where role = 'user' or c order by time_created`),
      between: db.prepare(`select ${walkCols} from (${walkFrom} and time_created > ? and time_created < ?) order by time_created`),
      partsIn: db.prepare('select message_id, data from part where message_id in (select value from json_each(?)) order by time_created'),
      one: db.prepare('select data from part where message_id = ? order by time_created'),
    };
    const qPromptText = db.prepare("select json_extract(data,'$.text') t from part where message_id = ? and json_extract(data,'$.type') = 'text' order by time_created");
    const qCount = db.prepare(`select count(*) c from message where session_id = ? and time_created > ? and json_extract(data,'$.role') = ? and ${NOT_SUMMARY}`);
    const qTools = db.prepare("select json_extract(data,'$.tool') tool, count(*) c from part where session_id = ? and time_created > ? and json_extract(data,'$.type') = 'tool' group by 1");
    const qSinceTok = db.prepare("select coalesce(sum(json_extract(data,'$.tokens.total')), 0) t from part where session_id = ? and time_created > ? and json_extract(data,'$.type') = 'step-finish'");
    const qLastAssistant = db.prepare(`select json_extract(p.data,'$.text') t, p.time_created ts from part p join message m on m.id = p.message_id where p.session_id = ? and p.time_created > ? and json_extract(p.data,'$.type') = 'text' and trim(json_extract(p.data,'$.text'), ' '||char(9)||char(10)||char(13)) != '' and json_extract(m.data,'$.role') = 'assistant' and ${NOT_SUMMARY.replaceAll('(data,', '(m.data,')} order by p.time_created desc limit 1`);
    for (const s of sessions) {
      const st = emptyStats();
      const dg = emptyDigest();
      st.files = 1;
      st.cwd = s.directory || null;
      st.tokensIn = s.tokens_input || 0;
      st.tokensOut = s.tokens_output || 0;
      st.cacheRead = s.tokens_cache_read || 0;
      st.firstTs = Number(s.time_created) || 0;
      st.lastTs = Number(s.time_updated) || st.firstTs;
      // Compaction records and opencode's resume messages are not prompts:
      // without this the turn an overflow interrupted counts — and reads — twice.
      const walk = opencodeWalk(db, qWalk, s, p);
      st.turns = qCount.get(s.id, 0, 'assistant').c;
      for (const t of qTools.all(s.id, 0)) {
        const name = t.tool || 'tool';
        st.tools[name] = (st.tools[name] || 0) + t.c;
        st.toolCalls += t.c;
        if (/web/i.test(name)) st.web += t.c;
      }
      const lastU = walk.last;
      st.prompts = walk.users - walk.skipped;
      const t0 = lastU ? Number(lastU.time_created) || 0 : 0;
      if (lastU) {
        const text = qPromptText.all(lastU.id).map((r) => r.t).filter(Boolean).join(' ');
        if (text.trim() && !text.trim().startsWith('<')) {
          dg.lastPromptText = clip(text);
          dg.lastPromptRaw = clipRaw(text);
          dg.lastPromptTs = t0;
        }
        dg.sinceTurns = qCount.get(s.id, t0, 'assistant').c;
        for (const t of qTools.all(s.id, t0)) {
          const name = t.tool || 'tool';
          dg.sinceTools[name] = (dg.sinceTools[name] || 0) + t.c;
          dg.sinceToolCalls += t.c;
        }
        dg.sinceTokens = qSinceTok.get(s.id, t0).t || 0;
      }
      // Only an answer NEWER than the prompt counts — a stale one means "working".
      const latestAnswer = qLastAssistant.get(s.id, 0);
      dg.lastAnswerTs = Number(latestAnswer?.ts) || 0;
      const lastA = qLastAssistant.get(s.id, t0);
      if (lastA && lastA.t) {
        dg.lastAssistantText = clip(lastA.t);
        dg.lastAssistantMd = clipRaw(lastA.t);
        dg.lastAssistantTs = Number(lastA.ts) || 0;
      }
      rows.push({ sessionId: s.id, timeCreated: Number(s.time_created) || 0, directory: s.directory || null, parsed: { stats: st, digest: dg } });
    }
  } catch { /* torn read / schema drift: keep previous */ } finally {
    try { db.close(); } catch {}
    mark(ocPhase);
  }
  ocMemo = { key, rows };
  return rows;
}

// Fallback discovery for installations where the exact-event plugin is absent:
// newest opencode conversation in `directory` created at/after `sinceMs` and
// not already claimed by another session. This is deliberately used only for
// unshared folders; same-folder panes cannot safely attribute a newest row.
// Read straight from the db so a just-created session is seen immediately.
export function captureOpencodeSession(directory, sinceMs, claimed) {
  if (!DatabaseSync || !directory) return null;
  let db;
  try { db = new DatabaseSync(opencodeDbPath(), { readOnly: true }); } catch { return null; }
  try {
    const rows = db.prepare(
      'select id, time_created from session where directory = ? and time_created >= ? order by time_created desc',
    ).all(directory, sinceMs);
    for (const r of rows) if (!claimed || !claimed.has(r.id)) return { id: r.id, timeCreated: Number(r.time_created) || 0 };
    return null;
  } catch { return null; } finally { try { db.close(); } catch {} }
}

// Does a pinned opencode conversation still exist? The launch line resumes by id
// (`opencode --session <ses_…>`), and opencode exits 1 with "Session not found"
// the moment the row is gone — verified on 1.18.9 — which would kill the pane on
// sight. So the pin is checked here, before it can reach the shell: a purged
// conversation starts fresh instead, the same honest fallback the Claude
// transcript check and the codex rollout check give.
export function opencodeSessionExists(id) {
  if (!DatabaseSync || !id) return false;
  let db;
  try { db = new DatabaseSync(opencodeDbPath(), { readOnly: true }); } catch { return false; }
  try {
    return !!db.prepare('select 1 from session where id = ?').get(id);
  } catch { return false; } finally { try { db.close(); } catch {} }
}

// Exact row metadata for a session id reported by the opencode plugin. The
// plugin tells us which id the pane is using; the database remains the local
// authority for its folder and whether it is a root conversation rather than a
// task/subagent child.
export function opencodeSessionInfo(id) {
  if (!DatabaseSync || !id) return null;
  let db;
  try { db = new DatabaseSync(opencodeDbPath(), { readOnly: true }); } catch { return null; }
  try {
    const row = db.prepare(
      'select id, directory, parent_id as parentId from session where id = ?',
    ).get(id);
    return row ? { id: row.id, directory: row.directory || null, parentId: row.parentId || null } : null;
  } catch { return null; } finally { try { db.close(); } catch {} }
}

// Newest fx conversation rooted at `directory`, created at/after `sinceMs`,
// skipping ids a sibling pane already claims. Each session's manifest carries
// its binding and freshness, so this reads a few small JSON files instead of
// spawning `fx sessions --json` on every repin beat.
export function captureFxSession(directory, sinceMs, claimed) {
  const root = path.join(process.env.HOME || '', '.fx', 'sessions');
  const want = path.resolve(directory);
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  let best = null;
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    if (claimed && claimed.has(e.name)) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(root, e.name, 'session.json'), 'utf8')); } catch { continue; }
    // workspace_root is the CURRENT binding; origin_workspace_root does not
    // move when a session is rebound, so matching on it would follow a
    // conversation that has since left this folder.
    if (!m || !m.workspace_root || path.resolve(m.workspace_root) !== want) continue;
    if ((m.created_at_ms || 0) < sinceMs) continue;
    const ts = m.updated_at_ms || m.created_at_ms || 0;
    if (!best || ts > best.ts) best = { id: e.name, ts };
  }
  return best ? { id: best.id } : null;
}

/** Does a pinned fx conversation still exist? The launch line resumes by id and
 *  fx exits 1 with "saved session not found." when it doesn't. */
export function fxSessionExists(id) {
  try { return fs.existsSync(fxEventsPath(id)); } catch { return false; }
}

// ---------- Antigravity CLI (SQLite: one db per conversation, see antigravity.js) ----------
// The decoded steps of a conversation are the one source for both the digest
// and the reader. They are kept, until the db or its WAL changes, only for the
// few conversations in use (a pane's pin, an open Reader): a change to one of
// those re-reads just its tail (readAgySteps). The bulk pass over every other
// conversation keeps only what it computed (stats and digest), so a long
// history no pane shows costs no memory once it is counted.
const AGY_STEPS_KEEP = 8;
const AGY_STEPS_BYTES = 64 * 1024 * 1024;
const agySteps = new Map(); // dbPath -> { key, steps, bytes }, least recently used first
const agyStepBytes = (st) => 200 + 2 * ((st.text?.length || 0) + (st.thinking?.length || 0)
  + (st.output?.length || 0) + (st.call?.args.length || 0) + (st.calls || []).reduce((n, c) => n + c.args.length, 0))
  + (st.images || []).reduce((n, im) => n + im.data.length, 0);
function agyStepsFor(p) {
  const key = agyChangeKey(p);
  if (!key) return null;
  const hit = agySteps.get(p);
  if (hit && hit.key === key) { agySteps.delete(p); agySteps.set(p, hit); return hit.steps; }
  let steps;
  // A torn read of a db being written: keep the previous read, try next poll.
  try { steps = readAgySteps(p, hit && hit.steps); } catch { return hit ? hit.steps : null; }
  agySteps.delete(p);
  const bytes = steps.reduce((n, st) => n + agyStepBytes(st), 0);
  if (bytes <= AGY_STEPS_BYTES) agySteps.set(p, { key, steps, bytes });
  let total = 0;
  for (const v of agySteps.values()) total += v.bytes;
  for (const [k, v] of agySteps) {
    if (agySteps.size <= AGY_STEPS_KEEP && total <= AGY_STEPS_BYTES) break;
    agySteps.delete(k); total -= v.bytes;
  }
  return steps;
}
// Exported for the tests: what the steps cache holds.
export const agyStepsCached = () => [...agySteps].map(([p, v]) => ({ path: p, bytes: v.bytes, steps: v.steps.length }));

// Stats and digest per conversation, until it changes, for the bulk pass and
// the Overview: `keep` (a pinned conversation) goes through the steps cache;
// any other is read whole when it changed, counted, and let go. A pinned one
// too big for the steps cache is then read whole once per change, not per poll.
const agyParsed = new Map(); // dbPath -> { key, parsed }
function agyParsedFor(p, keep) {
  const key = agyChangeKey(p);
  if (!key) return null;
  const hit = agyParsed.get(p);
  if (hit && hit.key === key) return hit.parsed;
  let steps;
  if (keep || agySteps.has(p)) steps = agyStepsFor(p);
  else { try { steps = readAgySteps(p); } catch { steps = null; } }
  if (!steps) return hit ? hit.parsed : null;
  const parsed = parseAgy(steps);
  if (agyParsed.size > 2000) agyParsed.clear();
  agyParsed.set(p, { key, parsed });
  return parsed;
}

// Files a tool call names, for the card's "touched" list. Large arguments are
// kept clipped (TEXT_KEEP), which no longer parse: the name is then read from
// the text, where it comes before the content.
const AGY_FILE_ARGS = ['TargetFile', 'AbsolutePath', 'Path', 'File', 'FilePath'];
function agyToolFile(args) {
  let a;
  try { a = JSON.parse(args || '{}'); } catch {
    for (const k of AGY_FILE_ARGS) {
      const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"`).exec(args || '');
      if (m) { try { return JSON.parse(`"${m[1]}"`); } catch {} }
    }
    return null;
  }
  for (const k of AGY_FILE_ARGS) if (a && typeof a[k] === 'string' && a[k]) return a[k];
  return null;
}
// A clipped text as a reader block's text, counting what was cut.
function agyText(text, fullLength) {
  const c = capText(text || '');
  return fullLength > (text || '').length ? { text: c.text, more: fullLength - c.text.length } : c;
}

function parseAgy(steps) {
  const st = emptyStats();
  const dg = emptyDigest();
  st.files = 1;
  const iso = (ms) => (ms ? new Date(ms).toISOString() : '');
  for (const s of steps) {
    if (s.unreadable) continue;
    if (s.ts) addTs(st, iso(s.ts));
    if (s.type === STEP.USER_INPUT) {
      if (s.cwd) st.cwd = s.cwd;
      if (!s.text?.trim()) continue;
      st.prompts++;
      digestPrompt(dg, s.text, iso(s.ts));
    } else if (s.type === STEP.PLANNER_RESPONSE) {
      st.turns++;
      dg.sinceTurns++;
      if (s.usage) {
        st.tokensIn += s.usage.in; st.tokensOut += s.usage.out; st.cacheRead += s.usage.cacheRead;
        dg.sinceTokens += s.usage.in + s.usage.out;
      }
      for (const c of s.calls) {
        st.toolCalls++;
        st.tools[c.name] = (st.tools[c.name] || 0) + 1;
        if (/^(search_web|read_url_content)$/.test(c.name)) st.web++;
        digestTool(dg, c.name, agyToolFile(c.args));
      }
      // The step index names the reply: a streaming answer that grows keeps it.
      if (s.text?.trim()) digestAssistant(dg, s.text, iso(s.ts), `agy:${s.idx}`);
    }
  }
  const last = steps[steps.length - 1];
  dg.running = !!last && stepInFlight(last);
  return { stats: st, digest: dg };
}

// One conversation at a time, so the bulk pass yields between them.
function* readAgy(pinned) {
  for (const c of listAgyConversations()) {
    const parsed = agyParsedFor(c.path, pinned.has(c.id));
    if (parsed) yield { id: c.id, cwd: c.cwd, activeMs: c.activeMs, parsed };
  }
}

// A finished run_command as the reader's shell block: its command line, what
// it printed and its exit code, from agy's own "Command exited with code N."
// preamble. Anything else (a refusal, a command moved to the background) stays
// an ordinary call and result.
function agyShell(args, output, outputLength) {
  let a;
  try { a = JSON.parse(args || '{}'); } catch { return null; }
  const m = /^Command exited with code (-?\d+)\.\s*(?:Command output:\n)?([\s\S]*)$/.exec(output || '');
  if (!m || typeof a?.CommandLine !== 'string') return null;
  const out = capText(m[2].replace(/\r\n/g, '\n'));
  if (outputLength > output.length) out.more = (out.more || 0) + outputLength - output.length;
  return { type: 'shell', command: a.CommandLine, stdout: out.text, ...(out.more ? { more: out.more } : {}), exitCode: Number(m[1]) };
}

// One conversation in reader blocks. Results are filed beside their call: a
// planner step names its calls, and each tool step answers one by call id.
function normalizeAgyDb(dbPath, out) {
  const steps = agyStepsFor(dbPath) || readAgySteps(dbPath);
  const stitch = makeStitcher();
  const calls = new Map(); // call id -> { msg, block }: a finished command replaces its call
  for (const s of steps) {
    const ts = s.ts || undefined;
    // A step whose payload couldn't be decoded: a marker in its place.
    if (s.unreadable) {
      out.push({ role: 'assistant', ts, kind: 'partial', blocks: [textBlock('text', `[Antigravity step ${s.idx} could not be read]`)] });
      continue;
    }
    if (s.type === STEP.USER_INPUT) {
      if (s.cwd) out.cwd = s.cwd;
      const blocks = [];
      if (s.text?.trim()) blocks.push(textBlock('text', s.text));
      // By reference: the locator is the step index (agyImageRef serves it).
      for (const im of s.images) blocks.push(imageBlock(s.idx, { b64: im.data.toString('base64'), mediaType: im.mediaType }));
      if (blocks.length) out.push({ role: 'user', ts, blocks });
      continue;
    }
    if (s.type === STEP.PLANNER_RESPONSE) {
      const msg = { role: 'assistant', ts, blocks: [] };
      if (s.usage) msg.usage = { ...s.usage };
      if (s.thinking?.trim()) msg.blocks.push(textBlock('thinking', s.thinking));
      if (s.text?.trim()) msg.blocks.push(textBlock('text', s.text));
      for (const c of s.calls) {
        const use = { type: 'tool_use', id: c.id, name: c.name, ...agyText(c.args, c.argsLength) };
        msg.blocks.push(use);
        stitch.register(use, msg);
        calls.set(c.id, { msg, block: use });
      }
      if (s.status === STATUS.ERROR && s.error) {
        msg.error = s.error;
        msg.kind = 'partial';
        msg.blocks.push(textBlock('text', s.error));
      }
      if (msg.blocks.length) out.push(msg);
      continue;
    }
    if (s.type === STEP.ERROR_MESSAGE) {
      out.push({ role: 'assistant', ts, kind: 'partial', error: s.error, blocks: [textBlock('text', s.error)] });
      continue;
    }
    if (s.call) {
      const failed = s.status === STATUS.ERROR;
      const shell = !failed && s.call.name === 'run_command' && agyShell(s.call.args, s.output, s.outputLength);
      const use = calls.get(s.call.id);
      if (shell && use) { use.msg.blocks[use.msg.blocks.indexOf(use.block)] = shell; continue; }
      const res = { type: 'tool_result', id: s.call.id, ...(s.output ? agyText(s.output, s.outputLength) : capText(s.error || '')), ...(failed ? { failed: true } : {}) };
      if (!stitch.file(s.call.id, res)) {
        out.push({ role: 'assistant', ts, blocks: [{ type: 'tool_use', id: s.call.id, name: s.call.name, ...agyText(s.call.args, s.call.argsLength) }, res] });
      }
    }
    // System messages (notices agy writes for the model), checkpoints and
    // other bookkeeping steps are not conversation.
  }
  const last = steps[steps.length - 1];
  if (last) out.activity = stepInFlight(last) ? 'working' : 'waiting';
}

// ---------- Hermes (SQLite: ~/.hermes/state.db, WAL) ----------
// sessions carry cwd + token totals; messages carry role/content/tool_name.
// Timestamps are float SECONDS — converted to ms for digest fields.
let hermesMemo = { key: '', rows: [] };

function readHermes() {
  if (!DatabaseSync) return [];
  const p = path.join(process.env.HOME || '', '.hermes', 'state.db');
  const ck = dbChangeKey(p);
  if (!ck) return [];
  if (hermesMemo.key === ck.key) return hermesMemo.rows;
  if (hermesMemo.key && Date.now() - ck.hotMs < 8_000) return hermesMemo.rows;
  let db;
  const hermesPhase = mark(PHASE.readHermes);
  try { db = new DatabaseSync(p, { readOnly: true }); } catch { mark(hermesPhase); return hermesMemo.rows; }
  const rows = [];
  try {
    const sessions = db.prepare('select * from sessions').all();
    const qLastUser = db.prepare("select content, timestamp from messages where session_id = ? and role = 'user' and active = 1 order by timestamp desc limit 1");
    const qRole = db.prepare("select count(*) c from messages where session_id = ? and timestamp > ? and role = ?");
    const qTools = db.prepare("select tool_name, count(*) c from messages where session_id = ? and timestamp > ? and tool_name is not null group by 1");
    const qTok = db.prepare("select coalesce(sum(token_count), 0) t from messages where session_id = ? and timestamp > ?");
    const qLastAssistant = db.prepare("select content, timestamp from messages where session_id = ? and role = 'assistant' and content is not null and content != '' and timestamp > ? order by timestamp desc limit 1");
    const qMaxTs = db.prepare('select max(timestamp) t from messages where session_id = ?');
    for (const s of sessions) {
      const st = emptyStats();
      const dg = emptyDigest();
      st.files = 1;
      st.cwd = s.cwd || null;
      st.tokensIn = s.input_tokens || 0;
      st.tokensOut = s.output_tokens || 0;
      st.cacheRead = s.cache_read_tokens || 0;
      st.firstTs = Math.round((Number(s.started_at) || 0) * 1000);
      const maxTs = qMaxTs.get(s.id)?.t;
      st.lastTs = maxTs ? Math.round(Number(maxTs) * 1000) : st.firstTs;
      st.prompts = qRole.get(s.id, 0, 'user').c;
      st.turns = qRole.get(s.id, 0, 'assistant').c;
      for (const t of qTools.all(s.id, 0)) {
        const name = t.tool_name || 'tool';
        st.tools[name] = (st.tools[name] || 0) + t.c;
        st.toolCalls += t.c;
        if (/web|search/i.test(name)) st.web += t.c;
      }
      const lastU = qLastUser.get(s.id);
      const t0 = lastU ? Number(lastU.timestamp) || 0 : 0; // seconds, for queries
      if (lastU) {
        const text = String(lastU.content || '');
        if (text.trim() && !text.trim().startsWith('<')) {
          dg.lastPromptText = clip(text);
          dg.lastPromptRaw = clipRaw(text);
          dg.lastPromptTs = Math.round(t0 * 1000);
        }
        dg.sinceTurns = qRole.get(s.id, t0, 'assistant').c;
        for (const t of qTools.all(s.id, t0)) {
          const name = t.tool_name || 'tool';
          dg.sinceTools[name] = (dg.sinceTools[name] || 0) + t.c;
          dg.sinceToolCalls += t.c;
        }
        dg.sinceTokens = qTok.get(s.id, t0).t || 0;
      }
      const latestAnswer = qLastAssistant.get(s.id, 0);
      dg.lastAnswerTs = Math.round((Number(latestAnswer?.timestamp) || 0) * 1000);
      const lastA = qLastAssistant.get(s.id, t0);
      if (lastA && lastA.content) {
        dg.lastAssistantText = clip(lastA.content);
        dg.lastAssistantMd = clipRaw(lastA.content);
        dg.lastAssistantTs = Math.round((Number(lastA.timestamp) || 0) * 1000);
      }
      rows.push({ directory: s.cwd || null, parsed: { stats: st, digest: dg } });
    }
  } catch { /* torn read / schema drift: keep previous */ } finally {
    try { db.close(); } catch {}
    mark(hermesPhase);
  }
  hermesMemo = { key: ck.key, rows };
  return rows;
}

// Cap how much of a transcript we load. A long-running agent's .jsonl can grow
// to hundreds of MB; reading it whole (and splitting into a line array) can OOM
// the single process. Above the cap we read only the tail (dropping the partial
// first line), which keeps the "since your last prompt" digest accurate while
// bounding memory — older cumulative totals for that one file become approximate.
const MAX_TRACE_BYTES = 12 * 1024 * 1024;
async function readTraceFile(p, size) {
  if (size <= MAX_TRACE_BYTES) return fsp.readFile(p, 'utf8');
  const fh = await fsp.open(p, 'r');
  try {
    const buf = Buffer.alloc(MAX_TRACE_BYTES);
    await fh.read(buf, 0, MAX_TRACE_BYTES, size - MAX_TRACE_BYTES);
    const s = buf.toString('utf8');
    const nl = s.indexOf('\n');
    return nl >= 0 ? s.slice(nl + 1) : s;
  } finally { await fh.close(); }
}

async function statsFor(p, parser, quietMs = 0) {
  const c = fileCache.get(p);
  const now = Date.now();
  // Dormant transcripts (untouched for a day) skip the stat entirely for a
  // minute at a time: hundreds of FUSE getattr round-trips per rebuild were
  // most of the Overview's first-open wait.
  if (c && c.statAt && now - c.statAt < 60_000 && c.mtimeMs && now - c.mtimeMs > 86_400_000) return c.parsed;
  let m;
  try { m = await fsp.stat(p); } catch { return null; }
  const key = `${m.mtimeMs}:${m.size}`;
  if (c && c.key === key) { c.statAt = now; c.mtimeMs = m.mtimeMs; return c.parsed; }
  // Don't read a file its owner is actively writing. OpenClaw's session fence
  // fingerprints metadata at nanosecond precision, and on the FUSE bucket our
  // reads can disturb what it sees — so while a fence-sensitive file is hot,
  // serve the previous parse and re-read once writes have gone quiet.
  if (quietMs && c && Date.now() - m.mtimeMs < quietMs) return c.parsed;
  // Parsing is synchronous CPU on THE event loop. A big transcript being
  // actively written changes every poll; re-parsing tens of MB once a second
  // starves every other request (blank app). Heavy files therefore re-parse
  // on a duty cycle: at most ~10% of wall time, capped at one parse per 10s.
  //
  // The wait is cost × 10 with NO 10s ceiling below it: a ceiling turns the
  // 10% into "one parse per 10s whatever it costs", so a transcript that takes
  // 7s to parse held the loop ~70% of the time (the 2026-10-19 Overview lag).
  // Parses now run on a worker (parseOffThread), so this guards a core rather
  // than the loop — but a cold or failed pool falls back to parsing here, and
  // a heavy file re-parsed every 10s is a core lost even off-thread. The 60s
  // ceiling bounds how stale such a file's digest can get.
  if (c && c.cost > 150 && Date.now() - c.at < Math.min(60_000, c.cost * 10)) return c.parsed;
  const kind = PARSER_KIND.get(parser);
  const t0 = Date.now();
  const parsed = await parseOffThread(p, m.size, kind);
  const cost = Date.now() - t0;
  if (!parsed) return null;
  // Name the file: "buildTraces stalled" in the watchdog says which phase, and
  // only this says which transcript grew heavy enough to matter.
  if (cost > 1000) console.error(`[traces] slow parse ${cost}ms ${kind} ${(m.size / 1048576).toFixed(1)}MB ${p}`);
  fileCache.set(p, { key, parsed, cost, at: t0, statAt: now, mtimeMs: m.mtimeMs });
  return parsed;
}

const PARSERS = { pi: parsePi, claude: parseClaude, codex: parseCodex, openclaw: parseOpenClaw, fx: parseFx };
const PARSER_KIND = new Map(Object.entries(PARSERS).map(([k, fn]) => [fn, k]));

/** Read and parse one transcript, start to finish. Runs on a trace-parse
 *  worker (see trace-parse-worker.js), or here when no worker is available.
 *  Returns null when the file can't be read or parsed. */
export async function statsFromFile(p, size, kind) {
  const parser = PARSERS[kind];
  let parsed;
  try { parsed = parser(await readTraceFile(p, size)); } catch { return null; }
  if (size > MAX_TRACE_BYTES) {
    if (parser === parseCodex || parser === parseClaude) {
      try { Object.assign(parsed.digest, await traceActivity(p, parser, emptyDigest)); }
      catch { parsed.digest.activityError = 'activity-unavailable'; }
    } else parsed.digest.activityError = 'activity-incomplete';
  }
  return parsed;
}

// ---------- parsing off the event loop ----------
// Parsing is synchronous JSON over whole transcripts. On the main thread it
// held ONE core and froze every request while it ran, however many cores the
// Space has; here it runs on a small pool and the loop only awaits a message.
//
// A file always goes to the same worker (hashed by path): traceActivity keeps
// a per-file append cursor in module state, and a worker that has seen the file
// resumes from it instead of rescanning from byte 0.
//
// AM_TRACE_WORKERS=0 parses in-process (the old behaviour). Any worker failure
// also falls back to in-process for that call, so a broken pool degrades to
// slow rather than to empty stats.
const POOL_SIZE = (() => {
  const env = process.env.AM_TRACE_WORKERS;
  if (env !== undefined && env !== '') return Math.max(0, Number(env) | 0);
  return Math.max(1, Math.min(4, os.availableParallelism() - 1));
})();
const pool = []; // index -> slot | undefined
let nextJob = 0;

// A parse that has not answered by now is not going to. The 24MB trace the
// review measured took 0.5s, so this is not a deadline anyone meets honestly —
// it is the point at which a silent worker stops holding its lane.
const JOB_DEADLINE_MS = Math.max(50, Number(process.env.AM_TRACE_JOB_DEADLINE_MS) || 30_000);
// Beyond this many outstanding jobs on one worker, parse in-process instead of
// queueing. A worker is one thread: a queue it cannot drain is just a slower
// way to never answer.
const MAX_PENDING = 64;

// A worker needs the paths a transcript might live under, and nothing else.
// Worker threads inherit the parent's whole environment by default — tokens
// and provider keys included — and `execArgv: []` does not change that. This
// is the entire environment one gets.
const WORKER_ENV_KEYS = ['HOME', 'PATH', 'TZ', 'NODE_ENV', 'DATA_DIR', 'AM_WORKSPACES_DIR',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCLAW_STATE_DIR', 'XDG_DATA_HOME',
  // Test-only, and only ever set by server/test/loop-offload.test.mjs.
  'AM_TRACE_WORKER_NEVER_REPLIES'];
export function workerEnv(from = process.env) {
  const env = {};
  for (const k of WORKER_ENV_KEYS) if (from[k] !== undefined) env[k] = from[k];
  // Nested pools help nobody: a worker parses in-process.
  env.AM_TRACE_WORKERS = '0';
  return env;
}

/** Settle every job waiting on this slot through the in-process fallback. */
function retireSlot(slot, why) {
  if (pool[slot.index] === slot) pool[slot.index] = undefined;
  for (const job of slot.pending.values()) { clearTimeout(job.timer); job.resolve({ fallback: true }); }
  slot.pending.clear();
  slot.inflight.clear();
  if (why === 'deadline') {
    console.error('[traces] parse worker stopped answering; replacing it');
    // Terminate, or the thread keeps the file handle and the CPU it is stuck on.
    try { slot.worker.terminate(); } catch { /* already gone */ }
  }
}

function slotFor(p) {
  let h = 0;
  for (let i = 0; i < p.length; i++) h = (h * 31 + p.charCodeAt(i)) | 0;
  const i = Math.abs(h) % POOL_SIZE;
  if (pool[i]) return pool[i];
  // execArgv: [] — a worker inherits the parent's node flags by default, and
  // some (--input-type, --eval) are rejected in a worker and kill it at start.
  // env — see workerEnv: the default is the parent's entire environment.
  const worker = new Worker(new URL('./trace-parse-worker.js', import.meta.url),
    { execArgv: [], env: workerEnv() });
  workersStarted++;
  const slot = { worker, index: i, pending: new Map(), inflight: new Map() };
  // Idle workers must not keep the process alive (tests, CLI scripts); a
  // worker is ref'd only while a job is outstanding on it.
  worker.unref();
  worker.on('message', ({ id, parsed, fallback }) => {
    const job = slot.pending.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    slot.pending.delete(id);
    slot.inflight.delete(job.key);
    if (!slot.pending.size) worker.unref();
    job.resolve(fallback ? { fallback: true } : { parsed });
  });
  worker.on('error', (e) => { console.error('[traces] parse worker error:', e && e.message); retireSlot(slot, 'error'); });
  worker.on('exit', () => retireSlot(slot, 'exit'));
  pool[i] = slot;
  return slot;
}

/**
 * One job on one slot, shared by every caller asking for the same read.
 *
 * A fresh worker has no append cursor for any file — the cursor lives in that
 * thread's own module state — so the first parse after a replacement rescans
 * from byte 0 rather than resuming a delta against a file it never saw. That
 * is what makes replacing a stuck worker safe, and it is why the cursor is not
 * carried across.
 */
function postJob(slot, key, p, size, kind) {
  const id = ++nextJob;
  const job = { key };
  const promise = new Promise((resolve) => {
    job.resolve = resolve;
    job.timer = setTimeout(() => retireSlot(slot, 'deadline'), JOB_DEADLINE_MS);
    job.timer.unref?.();
    slot.pending.set(id, job);
    slot.worker.ref();
    slot.worker.postMessage({ id, p, size, kind });
  });
  slot.inflight.set(key, promise);
  return promise;
}

async function parseOffThread(p, size, kind) {
  if (POOL_SIZE > 0) {
    let res;
    try {
      const slot = slotFor(p);
      // The same read asked for twice while the first is in flight is one job:
      // a rebuild and a request can land on the same path together.
      const key = `${p}\u0000${size}\u0000${kind}`;
      res = await (slot.inflight.get(key)
        || (slot.pending.size >= MAX_PENDING ? Promise.resolve({ fallback: true })
          : postJob(slot, key, p, size, kind)));
    } catch { res = { fallback: true }; }
    if (!res.fallback) return res.parsed;
  }
  return statsFromFile(p, size, kind);
}

/** Seams for server/test/loop-offload.test.mjs: the pool is module state. */
export const __parseOffThreadForTest = parseOffThread;
let workersStarted = 0;
export const __workersStartedForTest = () => workersStarted;
/** What a real pool worker's environment holds. */
export function __workerEnvKeysForTest(p = 'probe') {
  const slot = slotFor(p);
  const id = ++nextJob;
  return new Promise((resolve) => {
    const onMessage = (m) => {
      if (m.id !== id) return;
      slot.worker.off('message', onMessage);
      resolve(m.envKeys);
    };
    slot.worker.on('message', onMessage);
    slot.worker.ref();
    slot.worker.postMessage({ id, probe: 'env' });
  });
}
export function __killWorkersForTest() {
  const gone = pool.filter(Boolean).map((slot) => {
    const done = slot.worker.terminate().catch(() => {});
    retireSlot(slot, 'test');
    return done;
  });
  pool.length = 0;
  return Promise.all(gone);
}

// Directory walks (readdir over FUSE) also add up when repeated per rebuild —
// remember each file list briefly. New transcript files appear within 5s.
const listMemo = new Map(); // key -> { ts, val: Promise<string[]> }
function memoList(key, fn) {
  const c = listMemo.get(key);
  if (c && Date.now() - c.ts < 5_000) return c.val;
  const val = fn();
  listMemo.set(key, { ts: Date.now(), val });
  return val;
}

function claudeFiles() {
  return memoList('claude', claudeFilesUncached);
}
async function claudeFilesUncached() {
  const home = process.env.HOME || '';
  const dirs = [process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'), path.join(home, '.config', 'claude')]
    .filter(Boolean).filter((d, i, a) => a.indexOf(d) === i);
  const out = [];
  for (const d of dirs) {
    const proj = path.join(d, 'projects');
    let projects = [];
    try { projects = await fsp.readdir(proj, { withFileTypes: true }); } catch { continue; }
    for (const e of projects) {
      if (!e.isDirectory()) continue;
      let files = [];
      try { files = await fsp.readdir(path.join(proj, e.name)); } catch { continue; }
      for (const f of files) if (f.endsWith('.jsonl')) out.push(path.join(proj, e.name, f));
    }
  }
  return out;
}

function codexFiles() {
  return memoList('codex', codexFilesUncached);
}
async function codexFilesUncached() {
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
  const root = path.join(home, 'sessions');
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 5) return;
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  await walk(root, 0);
  return out;
}

/** Transcript path for a pinned fx session — its id is its directory name. */
function fxEventsPath(id) {
  return path.join(process.env.HOME || '', '.fx', 'sessions', id, 'events.jsonl');
}

function fxFiles() {
  return memoList('fx', fxFilesUncached);
}
async function fxFilesUncached() {
  // One directory per session, named by the session id; the transcript inside
  // is always events.jsonl. `sessions/latest` holds per-workspace pointers, not
  // a session, and has no events.jsonl — so it drops out for free.
  const root = path.join(process.env.HOME || '', '.fx', 'sessions');
  let ents = [];
  try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = path.join(root, e.name, 'events.jsonl');
    try { await fsp.stat(p); out.push(p); } catch { /* not a session dir */ }
  }
  return out;
}

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/;

// Breadcrumb the whole build so a wedge anywhere in it is attributed to
// 'buildTraces' (the db reads narrow it further to their own phase). tracked()
// restores the prior breadcrumb even if the build throws.
function build() { return tracked(PHASE.buildTraces, buildImpl); }

async function buildImpl() {
  const sessions = store.list();
  const byClaudeUuid = new Map(sessions.filter((s) => s.cli === 'claude' && s.sessionUuid).map((s) => [s.sessionUuid, s]));
  const byCodexId = new Map(sessions.filter((s) => s.codexSessionId).map((s) => [s.codexSessionId, s]));

  const perSession = new Map(); // session id -> aggregate stats
  const digests = new Map();    // session id -> digest of the freshest file
  const other = emptyStats();
  const totals = emptyStats();

  const attribute = (session, parsed) => {
    if (!parsed) return;
    const { stats, digest } = parsed;
    mergeInto(totals, stats);
    if (session) {
      if (!perSession.has(session.id)) perSession.set(session.id, emptyStats());
      mergeInto(perSession.get(session.id), stats);
      const prev = digests.get(session.id);
      if (!prev || stats.lastTs > prev._ts) digests.set(session.id, { ...digest, _ts: stats.lastTs });
    } else {
      mergeInto(other, stats);
    }
  };

  const seenFiles = new Set(); // for fileCache eviction (rotated/deleted transcripts)
  for (const p of await claudeFiles()) {
    seenFiles.add(p);
    const m = path.basename(p).match(UUID_RE);
    attribute(m ? byClaudeUuid.get(m[1]) : null, await statsFor(p, parseClaude));
    await yieldLoop();
  }
  // Codex fallback: sessions created before capture-and-pin have no
  // codexSessionId — attribute their rollouts by cwd when it's unambiguous.
  const byCodexCwd = new Map();
  for (const s of sessions.filter((x) => x.cli === 'codex')) {
    const key = path.resolve(WORKSPACES_DIR, s.path ?? s.id);
    byCodexCwd.set(key, byCodexCwd.has(key) ? 'ambiguous' : s);
  }
  for (const p of await codexFiles()) {
    seenFiles.add(p);
    const parsed = await statsFor(p, parseCodex);
    await yieldLoop();
    if (!parsed) continue;
    if (parsed.stats.subagent) continue; // Codex guardian subagent — not the user's thread
    const m = path.basename(p).match(UUID_RE);
    let session = m ? byCodexId.get(m[1]) : null;
    if (!session && parsed.stats.cwd) {
      const hit = byCodexCwd.get(parsed.stats.cwd);
      if (hit && hit !== 'ambiguous') session = hit;
    }
    attribute(session, parsed);
  }

  // fx: pinned session id first (the runner captures it at launch — see
  // scheduleFxCapture), then cwd for unpinned sessions that hold their folder
  // alone. The session id IS the directory name, so the pin is read off the path.
  const byFxId = new Map(sessions.filter((s) => s.fxSessionId).map((s) => [s.fxSessionId, s]));
  // Only UNPINNED panes may claim a log by folder. A pinned pane already knows
  // exactly which conversation is its own, and a folder can hold several fx
  // sessions (older ones, or some started outside Agent Manager) — letting those
  // land on the pinned tile merges foreign turns and tokens into it, and the
  // newest of them would win the digest while the pane resumes something else.
  const byFxCwd = new Map();
  for (const s of sessions.filter((x) => x.cli === 'fx' && !x.fxSessionId)) {
    const key = path.resolve(WORKSPACES_DIR, s.path ?? s.id);
    byFxCwd.set(key, byFxCwd.has(key) ? 'ambiguous' : s);
  }
  for (const p of await fxFiles()) {
    seenFiles.add(p);
    const parsed = await statsFor(p, parseFx);
    await yieldLoop();
    if (!parsed) continue;
    let session = byFxId.get(path.basename(path.dirname(p))) || null;
    if (!session && parsed.stats.cwd) {
      const hit = byFxCwd.get(path.resolve(parsed.stats.cwd));
      if (hit && hit !== 'ambiguous') session = hit;
    }
    attribute(session, parsed);
  }

  const byPiUuid = new Map(sessions.filter((s) => s.cli === 'pi' && s.sessionUuid).map((s) => [s.sessionUuid, s]));
  const piPaths = await piFiles();
  const piIdCounts = new Map();
  for (const p of piPaths) {
    const id = path.basename(p).match(UUID_RE)?.[1];
    if (id) piIdCounts.set(id, (piIdCounts.get(id) || 0) + 1);
  }
  for (const p of piPaths) {
    seenFiles.add(p);
    const m = path.basename(p).match(UUID_RE);
    attribute(m && piIdCounts.get(m[1]) === 1 ? byPiUuid.get(m[1]) : null, await statsFor(p, parsePi));
    await yieldLoop();
  }

  // OpenClaw: every pane shares the ONE embedded agent (agent "main"), so its
  // traces belong to the single OpenClaw session when unambiguous, else other.
  const ocSessions = sessions.filter((s) => s.cli === 'openclaw');
  const ocOwner = ocSessions.length === 1 ? ocSessions[0] : null;
  for (const p of await openclawFiles()) {
    seenFiles.add(p);
    // OpenClaw state lives on LOCAL disk now (see entrypoint.sh), so reads no
    // longer risk tripping its metadata fence like on FUSE — keep a small
    // quiet margin anyway since its session fence is unusually touchy.
    attribute(ocOwner, await statsFor(p, parseOpenClaw, 10_000));
    await yieldLoop();
  }
  // Evict cache entries for files that no longer exist (rotated Codex rollouts,
  // deleted transcripts) so fileCache doesn't grow unbounded on a long-lived Space.
  for (const k of fileCache.keys()) if (!seenFiles.has(k)) fileCache.delete(k);

  // opencode: attribute by the PINNED ses_ id first (the runner captures it at
  // launch — see scheduleOpencodeCapture). Two agents in one folder are
  // otherwise indistinguishable: opencode has no per-conversation handle, so a
  // bare directory match marks a shared folder 'ambiguous' and shows nothing.
  // Directory is kept only as a fallback for UNPINNED sessions that hold their
  // folder alone (legacy sessions, dedicated folders).
  const ocRows = readOpencode();
  const ocById = new Map(ocRows.map((r) => [r.sessionId, r]));
  const pinnedIds = new Set(sessions.filter((s) => s.cli === 'opencode' && s.opencodeSessionId).map((s) => s.opencodeSessionId));
  const attributed = new Set();
  for (const s of sessions.filter((x) => x.cli === 'opencode' && x.opencodeSessionId)) {
    const r = ocById.get(s.opencodeSessionId);
    if (r) { attribute(s, r.parsed); attributed.add(r.sessionId); }
  }
  const opencodeByDir = new Map();
  for (const s of sessions.filter((x) => x.cli === 'opencode' && !x.opencodeSessionId)) {
    const key = path.resolve(WORKSPACES_DIR, s.path ?? s.id);
    opencodeByDir.set(key, opencodeByDir.has(key) ? 'ambiguous' : s);
  }
  for (const r of ocRows) {
    if (attributed.has(r.sessionId) || pinnedIds.has(r.sessionId)) continue; // placed by pin, or reserved for one
    const hit = r.directory ? opencodeByDir.get(path.resolve(r.directory)) : null;
    attribute(hit && hit !== 'ambiguous' ? hit : null, r.parsed);
  }

  // Hermes: same story — sessions record their cwd.
  const hermesByDir = new Map();
  for (const s of sessions.filter((x) => x.cli === 'hermes')) {
    const key = path.resolve(WORKSPACES_DIR, s.path ?? s.id);
    hermesByDir.set(key, hermesByDir.has(key) ? 'ambiguous' : s);
  }
  for (const { directory, parsed } of readHermes()) {
    const hit = directory ? hermesByDir.get(path.resolve(directory)) : null;
    attribute(hit && hit !== 'ambiguous' ? hit : null, parsed);
  }

  // Antigravity: one database per conversation, named by its id. The pin
  // (antigravityConversationId, captured by the runner — see
  // scheduleAgyCapture) places it; otherwise the folder it runs in, for an
  // unpinned pane that holds that folder alone (same rules as fx).
  const byAgyId = new Map(sessions.filter((s) => s.cli === 'antigravity' && s.antigravityConversationId).map((s) => [s.antigravityConversationId, s]));
  // A pane that once shared its folder (antigravityCaptureSince) is given
  // nothing older than that: the conversations there may be the sibling's.
  const byAgyCwd = new Map();
  for (const s of sessions.filter((x) => x.cli === 'antigravity' && !x.antigravityConversationId)) {
    const key = path.resolve(WORKSPACES_DIR, s.path ?? s.id);
    byAgyCwd.set(key, byAgyCwd.has(key) ? 'ambiguous' : s);
  }
  for (const { id, cwd, activeMs, parsed } of readAgy(byAgyId)) {
    let session = byAgyId.get(id) || null;
    if (!session && cwd) {
      const hit = byAgyCwd.get(path.resolve(cwd));
      if (hit && hit !== 'ambiguous' && activeMs >= (hit.antigravityCaptureSince || 0)) session = hit;
    }
    attribute(session, parsed);
    await yieldLoop();
  }

  return { perSession, digests, other, totals, sessions };
}

// Stale-while-revalidate: a build over a large transcript history can take
// longer than the poll interval. Serve the last result INSTANTLY and refresh
// in the background, and never run two builds at once — otherwise every poll
// kicked off a fresh overlapping build and pinned the event loop (the Overview
// lag). The first-ever call (no cached value) awaits the build once.
let building = null;
function memoized(force = false) {
  const fresh = !force && resultMemo.val && Date.now() - resultMemo.ts < TTL;
  if (fresh) return resultMemo.val;
  if (!building) {
    const startedAt = Date.now();
    building = build()
      .then((v) => { v.startedAt = startedAt; resultMemo = { ts: Date.now(), val: Promise.resolve(v) }; return v; })
      .catch(() => resultMemo.val || Promise.resolve({ perSession: new Map(), digests: new Map(), other: emptyStats(), totals: emptyStats(), sessions: store.list() }))
      .finally(() => { building = null; });
  }
  return resultMemo.val || building;
}

// Exposed for tests: the unread cursor's rules live in the parser, and a
// hand-built digest object would exercise none of them.
export const __parseClaudeForTest = parseClaude;
export const __parseCodexForTest = parseCodex;
export const __readOpencodeForTest = () => readOpencode();

export async function buildTraces() {
  const { perSession, totals, sessions } = await memoized();
  // Every agent session gets a row, traced or not; files that belong to no
  // live session (deleted panes, ambiguous attribution) only show in totals.
  return {
    sessions: sessions
      // Remote agents are excluded on purpose: their tokens are spent by a
      // harness on the operator's own machine, so counting them here would
      // inflate this Space's usage with numbers we never paid and cannot see.
      .filter((s) => s.cli !== 'shell' && !PASSIVE_CLIS.includes(s.cli) && !isRemote(s.cli))
      .map((s) => ({ id: s.id, name: s.name, cli: s.cli, path: s.path, ...(perSession.get(s.id) || emptyStats()) }))
      .sort((a, b) => b.lastTs - a.lastTs),
    totals,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Per-session "since your last prompt" digests, keyed by session id.
 *
 * `since` (ms): only from a build that began at or after it, so whatever was on
 * disk then is in it. The stale-while-revalidate answer is a build from before
 * the reply an agent just wrote; the sidebar asks with this when an agent stops
 * working, so its frame does not drop to a bare logo until the next poll
 * (#242). At most the build under way and one more.
 */
export async function traceDigests({fresh = false, since = 0} = {}) {
  let result = await (fresh && building ? building : memoized());
  for (let i = 0; i < 2 && since && (result.startedAt || 0) < since; i++) {
    memoized(true);
    result = await (building || memoized());
  }
  return result.digests;
}

/** Targeted digest for ONE session — parses only its own transcript files so
 *  the Overview can fill tiles progressively instead of waiting for the full
 *  build. Cheap for Claude (transcript filename == sessionUuid) and Codex (the
 *  pinned rollout); db-backed CLIs return null and ride the bulk pass. Parsed
 *  files land in the shared per-file cache, so nothing is read twice. */
export async function digestFor(s) {
  try {
    // A remote agent's conversation IS its message folder — nothing to parse,
    // and no transcript on this machine to find.
    if (isRemote(s.cli)) return remoteDigest(s);
    if (s.cli === 'pi' && s.sessionUuid) {
      const hit = await findTrace(s);
      if (hit) return (await statsFor(hit.src, parsePi))?.digest || null;
    }
    if (s.cli === 'claude' && s.sessionUuid) {
      let best = null;
      for (const p of await claudeFiles()) {
        if (!path.basename(p).includes(s.sessionUuid)) continue;
        const parsed = await statsFor(p, parseClaude);
        if (parsed && (!best || parsed.stats.lastTs > best.stats.lastTs)) best = parsed;
      }
      return best ? best.digest : null;
    }
    if (s.cli === 'codex' && s.codexRollout && fs.existsSync(s.codexRollout)) {
      const parsed = await statsFor(s.codexRollout, parseCodex);
      if (parsed && !parsed.stats.subagent) return parsed.digest;
    }
    if (s.cli === 'fx' && s.fxSessionId) {
      const p = fxEventsPath(s.fxSessionId);
      if (fs.existsSync(p)) {
        const parsed = await statsFor(p, parseFx);
        if (parsed) return parsed.digest;
      }
    }
    if (s.cli === 'antigravity' && agyConversationExists(s.antigravityConversationId)) {
      const parsed = agyParsedFor(agyConversationPath(s.antigravityConversationId), true);
      if (parsed) return parsed.digest;
    }
  } catch { /* fall through to the bulk pass */ }
  return null;
}

/** Where this session's raw conversation trace lives on disk, so an agent (or
 *  the operator) can read it directly at whatever depth it wants instead of
 *  asking us to summarize. Only the CLIs whose conversation we can pin down to
 *  ONE session get a location; the rest return null rather than a path that
 *  might belong to a sibling. */
export async function traceLocation(s) {
  try {
    if (s.cli === 'pi' && s.sessionUuid) {
      const hit = await findTrace(s);
      return hit ? { format: 'jsonl', path: hit.src } : null;
    }
    if (s.cli === 'claude' && s.sessionUuid) {
      for (const p of await claudeFiles()) {
        if (path.basename(p).includes(s.sessionUuid)) return { format: 'jsonl', path: p };
      }
      return null;
    }
    if (s.cli === 'codex' && s.codexRollout && fs.existsSync(s.codexRollout)) {
      return { format: 'jsonl', path: s.codexRollout };
    }
    if (s.cli === 'opencode' && s.opencodeSessionId) {
      const p = opencodeDbPath();
      if (fs.existsSync(p)) return { format: 'sqlite', path: p, sessionId: s.opencodeSessionId };
    }
    if (s.cli === 'fx' && s.fxSessionId) {
      const p = fxEventsPath(s.fxSessionId);
      if (fs.existsSync(p)) return { format: 'jsonl', path: p };
    }
    if (s.cli === 'antigravity' && agyConversationExists(s.antigravityConversationId)) {
      return { format: 'sqlite', path: agyConversationPath(s.antigravityConversationId) };
    }
  } catch {}
  return null;
}

// ---------- Trace panel: ONE session, read in full, on demand ----------
// Deliberately NOT part of buildTraces()/traceDigests(): those walk every
// session on a ~1Hz poll and memoize per file, so making them retain turns
// would balloon memory across the whole Space (spec §2). This path is only
// entered when a Trace panel is open, and it memoizes exactly ONE session.
//
// Shape borrowed from the Hub's trace viewer (moon-landing
// server/lib/datasets/trace/): every harness normalizes into the same
// `{ role, blocks[] }` message, and the renderer only ever knows about block
// types — never about harnesses. Adding a harness = one normalizer, zero UI
// changes. See the notes on `stitchTool` below for why results are blocks
// inside a message rather than a `toolResult` field on the turn.
//
// Message = {
//   role: 'user' | 'assistant' | 'system',
//   kind?: 'final' | 'update',            // codex: only 'final' is the answer
//   ts?: number,                          // epoch ms
//   model?: string,
//   usage?: { in, out, cacheRead },
//   error?: string,                       // claude: the request failed (`authentication_failed`, …)
//   blocks: Block[],
// }
// Block =
//   | { type:'text',        text, more? }
//   | { type:'thinking',    text, more? }
//   | { type:'tool_use',    id?, name, text, more? }    // text = serialized args
//   | { type:'tool_result', id?, text, more?, failed? }
//   | { type:'shell',       command, stdout?, stderr?, exitCode? }
//   | { type:'image',       ref, mediaType, bytes, width?, height? }  // never the data:
//                                         // GET …/image/:ref serves it (trace-images.js)
//   | { type:'compaction',  text }
//
// `more` = number of characters dropped, so the UI can say "+412 KB more"
// instead of pretending it has the whole thing.

const VIEW_BLOCK_CAP = 20_000;      // chars retained per block (spec §10 Q3)
const VIEW_MAX_MESSAGES = 20_000;   // hard stop; a 6 MB session is ~40k lines
const VIEW_YIELD_LINES = 2_000;     // hand the loop back every N lines

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function capText(value, cap = VIEW_BLOCK_CAP) {
  const t = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2) || '';
  return t.length <= cap ? { text: t } : { text: t.slice(0, cap), more: t.length - cap };
}
const textBlock = (type, value) => ({ type, ...capText(value) });

// The bucket mount serves stale directory listings: a file written seconds ago
// can read as absent (spec §2). Retry before believing it.
async function statRetry(p, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { return await fsp.stat(p); } catch { if (i < tries - 1) await sleep(150); }
  }
  return null;
}

// ---------- tool-result stitching ----------
// Parallel tool calls finish out of order, so a result can arrive several lines
// after a *later* call was already recorded — and in Claude transcripts results
// arrive on a different line (a `type:'user'` line) entirely. Keying results by
// tool_use_id and inserting them next to their call is what makes the collapsed
// "3 tool calls (Bash, Read)" group renderable at all. This is the single most
// valuable thing to copy from the Hub viewer (ToolResultStitcher in
// lib/datasets/trace/utils.ts); a `toolResult` field on the turn cannot express
// it.
function makeStitcher() {
  const byId = new Map(); // toolCallId -> { msg, useBlock }
  return {
    register(useBlock, msg) { if (useBlock.id) byId.set(useBlock.id, { msg, useBlock }); },
    /** true if filed next to its call; false if the call was never seen.
     *  `after` (a result's images) goes right behind the result. */
    file(id, resultBlock, after = []) {
      const hit = id ? byId.get(id) : null;
      if (!hit) return false;
      const at = hit.msg.blocks.indexOf(hit.useBlock);
      if (at === -1) { hit.msg.blocks.push(resultBlock, ...after); return true; }
      let i = at + 1;
      while (i < hit.msg.blocks.length && (hit.msg.blocks[i].type === 'tool_result' || hit.msg.blocks[i].type === 'image')) i++;
      hit.msg.blocks.splice(i, 0, resultBlock, ...after);
      return true;
    },
  };
}

// Where a record starts in its file, set on every record either reader below
// yields. An image ref is this offset plus a hash (trace-images.js).
const RECORD_AT = Symbol('record offset');

// ---------- line-oriented harnesses ----------
// `range` (optional) reads only a BYTE WINDOW of the file — see the window
// reader below. Without it the whole file streams through, which is what the
// index-mode readers and the summary pass still want.
async function* jsonLines(file, range = null) {
  if (range) { yield* rangeJsonLines(file, range); return; }
  // Split on the BUFFER, as the window reader does, so every record knows the
  // byte offset it starts at (RECORD_AT) — that is what an image ref points to.
  // A line longer than a chunk is collected in pieces and joined once, so a
  // multi-MB record costs one copy rather than one per chunk.
  const pieces = [];
  let base = 0;      // file offset of the first byte not yet consumed
  let n = 0;
  const parse = (buf) => {
    const line = buf.toString('utf8');
    if (!line.trim()) return null;
    try { return JSON.parse(line); } catch { return null; }
  };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
    let i = 0;
    for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, i)) {
      const at = base;
      const line = pieces.length ? Buffer.concat([...pieces.splice(0), chunk.subarray(i, nl)]) : chunk.subarray(i, nl);
      base += line.length + 1;
      i = nl + 1;
      const j = parse(line);
      if (!j || typeof j !== 'object') continue;
      j[RECORD_AT] = at;
      yield j;
      // A long run of tiny lines can still hog a tick.
      if (++n % VIEW_YIELD_LINES === 0) await yieldLoop();
    }
    if (i < chunk.length) pieces.push(chunk.subarray(i));
  }
  if (pieces.length) {
    const j = parse(Buffer.concat(pieces));
    if (j && typeof j === 'object') { j[RECORD_AT] = base; yield j; }
  }
}

// Bytes [from, to) of a file, as one buffer. Callers bound the span themselves
// (WINDOW_MAX_BYTES), so this never has to stream.
async function rangeBuf(file, from, to) {
  const len = Math.max(0, to - from);
  if (!len) return Buffer.alloc(0);
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, from);
    return bytesRead === len ? buf : buf.subarray(0, bytesRead);
  } finally { await fh.close(); }
}

// One byte window of a .jsonl, aligned to line boundaries.
//
// `range` is { from, to, aligned, eof } and is FILLED IN with the { start, end }
// this actually consumed, which is what the client gets back as a cursor:
//   - a window that begins mid-line drops that fragment — the window BEFORE it
//     ends at `start` and owns that line, so nothing is read twice or lost;
//   - a file being appended to right now ends in a half-written line, which is
//     nobody's yet: `end` stops before it, and the next `after: end` picks it up
//     once it is whole.
// Line splitting happens on the BUFFER, not on decoded text: an arbitrary byte
// offset can cut a UTF-8 character in half, and offsets derived from the decoded
// string would then be a byte or two off — enough to corrupt the next cursor.
async function* rangeJsonLines(file, range) {
  const buf = range.buf || await rangeBuf(file, range.from, range.to);
  let i = 0;
  if (!range.aligned) {
    const nl = buf.indexOf(0x0a);
    i = nl < 0 ? buf.length : nl + 1;
  }
  range.start = range.from + i;
  range.end = range.start;
  let n = 0;
  while (i < buf.length) {
    range.recordOffset = range.from + i;
    range.recordPart = 0;
    const nl = buf.indexOf(0x0a, i);
    const last = nl < 0;
    // Mid-file, an unterminated tail belongs to the next window.
    if (last && !range.eof) break;
    const line = buf.toString('utf8', i, last ? buf.length : nl);
    i = last ? buf.length : nl + 1;
    let j = null;
    let whole = false;
    if (line.trim()) { try { j = JSON.parse(line); whole = true; } catch { whole = false; } }
    // A newline ends a line whether or not we could read it. The FINAL line of a
    // file has no newline to prove it is finished, so it counts as consumed only
    // if it parses: a transcript can legitimately end without a newline, and an
    // agent halfway through writing one looks exactly the same until it does.
    if (!last || whole) range.end = range.from + i;
    if (!whole) continue;
    if (j && typeof j === 'object') j[RECORD_AT] = range.recordOffset;
    yield j;
    if (++n % VIEW_YIELD_LINES === 0) await yieldLoop();
  }
}

// Claude Code — $CLAUDE_CONFIG_DIR/projects/<slug>/<uuid>.jsonl
// Streaming writes the SAME message.id across several lines, each carrying the
// same usage. parseClaude() above dedupes by dropping repeats; a viewer must
// instead MERGE them, or half the assistant text disappears. So: first line for
// an id creates the message and owns the usage, later lines append blocks.
// A prompt typed while the agent is mid-turn is not written as a `user` message
// at all. Claude Code queues it:
//   {"type":"queue-operation","operation":"enqueue","content":"<the prompt>"}
// and the text exists NOWHERE else until the queue is consumed. Two things then
// happen, and they need opposite treatment:
//   - `dequeue` (86 of 91 in the reference transcript): the prompt arrives as an
//     ordinary user message afterwards, so the queued copy must give way to it
//     or the reader shows the same prompt twice;
//   - `remove` (5 of 91): it never arrives. The queue record is the only copy
//     there will ever be — which is why those prompts were invisible in the
//     reader, permanently, not late.
// The two paths are distinguishable from the records alone, which matters
// because a window can contain the enqueue and not the message that follows it:
// `dequeue` carries no content and pops the oldest queued prompt (the real
// message is coming, so the queued copy stands down), while `remove` names the
// text it takes out (nothing else will carry it, so the queued copy is what the
// reader gets). Text matching against later messages was the first attempt and
// it double-rendered a prompt the operator had queued eight times in a loop:
// the window held six enqueues and two of the messages.
const queueKey = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// The same filter the rest of this file applies to user text: an enqueued
// `<task-notification>` is the harness talking to itself, not something the
// operator typed. One of the five removes in the reference transcript is exactly
// that, and showing it as a prompt would be a new bug in place of the old one.
// Codex injects the project's AGENTS.md as an ordinary user message rather than
// as a tagged envelope, so the tag list alone let it through and the reader
// showed the manager's own environment instructions as the operator's first
// prompt (and counted it as an exchange). Matched on the two-line SHAPE Codex
// emits, not on the words: a prompt that merely mentions AGENTS.md or quotes a
// skill is a real prompt and must survive.
const AGENTS_ENVELOPE = /^#\s*AGENTS\.md instructions\s*\n(?:\s*\n)*<INSTRUCTIONS>/;
const isHarnessText = (t) => /^<(?:task-notification|environment_context|system-reminder|app-context|recommended_plugins|fork-boilerplate)(?:\s|>)/.test(t.trimStart())
  || AGENTS_ENVELOPE.test(t.trimStart())
  || t.startsWith('[Request interrupted') || t.startsWith('[SYSTEM NOTIFICATION');

async function normalizeClaude(file, out, range, allowSubagent = false) {
  // Where a FORK's own conversation starts.
  //
  // `subagent_type: "fork"` inherits the parent's transcript — the harness says
  // so itself, in the boilerplate that ends the inherited part: "You are a
  // worker fork. The transcript above is the parent's history — inherited
  // reference, not your situation." The last inherited record is the `Agent`
  // call that created this fork, so rendering the file whole makes a fork
  // appear to have spawned itself, with its own summary line crediting it with
  // one sub-agent — and expanding that row opens the same transcript again,
  // without bound. Same shape as codex's `fork_turns: "all"`, one harness over.
  let forkEnd = null;
  const stitch = makeStitcher();
  const byMsgId = new Map();
  const pending = [];   // queued prompts, oldest first, until dequeued or removed
  for await (const j of jsonLines(file, range)) {
    // These embed whole file contents; share.js drops them and so do we.
    if (j.type === 'file-history-snapshot' || j.type === 'file-history-delta') continue;
    // `isMeta` is the harness talking to itself, and dropped — with one
    // exception, added for the reader's sub-agent strip: a `task-notification`
    // is the ONLY record that says a sub-agent finished, and what it handed
    // back. In a sub-agent's own transcript (CLI 2.1.209) those records carry
    // isMeta, while in a parent's they do not, so dropping them meant a
    // sub-agent that spawned sub-agents could never show any of them as done.
    // It still renders as a `system` turn, which the reader does not draw.
    if ((j.isMeta || j.sourceToolUseID) && j.origin?.kind !== 'task-notification') continue;
    if (j.type === 'queue-operation') {
      // Classified on the RAW record, rendered unwrapped. A `pasted_content`
      // wrapper is the harness quoting what the operator pasted, so a wrapped
      // envelope is by definition not harness output — and testing the
      // unwrapped text would drop the prompt of anyone asking what a
      // <system-reminder> is. The pending/remove key stays on the unwrapped
      // text, which is consistent because both sides compute it the same way.
      const raw = String(j.content == null ? '' : j.content);
      const content = unwrapPasted(raw);
      const text = queueKey(content);
      if (range?.reader) {
        if (isHarnessText(queueKey(raw))) continue;
        out.push({ role: 'system', ts: Date.parse(j.timestamp) || undefined, blocks: [],
          // `reason` distinguishes a prompt that was DELIVERED into the running
          // turn (`absorbed_mid_turn`) from one the queue dropped. The reader
          // has to tell them apart: one was answered, the other never arrived.
          event: { type: 'queue', operation: j.operation, text: content,
            ...(j.reason ? { reason: String(j.reason) } : {}),
            // The removal names the queue entry it took. The enqueue names
            // nothing at all, so this is the only identity in the lifecycle —
            // and it is what lets the reader tell two identical messages apart.
            ...(j.commandUuid ? { commandUuid: String(j.commandUuid) } : {}) } });
        continue;
      }
      if (j.operation === 'enqueue') {
        // Harness noise is not a prompt: one of the five removes in the
        // reference transcript is an enqueued <task-notification>, and showing
        // that as something the operator typed would be a new bug for an old one.
        if (!text || isHarnessText(queueKey(raw))) continue;
        const msg = {
          role: 'user',
          ts: j.timestamp ? Date.parse(j.timestamp) || undefined : undefined,
          queued: true,
          blocks: [textBlock('text', content)],
        };
        out.push(msg);
        pending.push({ text, msg });
        msg.superseded = true;   // until a `remove` proves it is the only copy
      } else if (j.operation === 'dequeue') {
        // popped into a request: the ordinary user message is on its way, and
        // that one keeps the prompt. Positional, because dequeue names no text.
        pending.shift();
      } else if (j.operation === 'remove') {
        const at = pending.findIndex((p) => p.text === text);
        if (at >= 0) pending.splice(at, 1)[0].msg.superseded = false;
      }
      continue;
    }
    // How an absorbed prompt is actually handed to the model: a queued_command
    // attachment carrying the text and the id of the queue entry it came from.
    // A window can begin after the enqueue and the removal and still contain
    // this, which is otherwise a prompt the reader never hears about.
    //
    // Only when it names its queue entry: without that id there is no way to
    // tell it apart from the removal of the same text, and showing both would
    // be the duplicate this whole area keeps producing.
    if (j.type === 'attachment' && j.attachment?.type === 'queued_command'
      && j.attachment?.source_uuid && range?.reader) {
      const rawPrompt = String(j.attachment.prompt == null ? '' : j.attachment.prompt);
      const prompt = unwrapPasted(rawPrompt);
      if (queueKey(prompt) && !isHarnessText(queueKey(rawPrompt))) {
        out.push({ role: 'system', ts: Date.parse(j.timestamp) || undefined, blocks: [],
          event: { type: 'queue', operation: 'delivered', text: prompt,
            commandUuid: String(j.attachment.source_uuid) } });
      }
      continue;
    }
    if (j.type !== 'user' && j.type !== 'assistant') continue;

    const m = j.message;
    if (!m) continue;
    const ts = j.timestamp ? Date.parse(j.timestamp) || undefined : undefined;
    if (!out.cwd && j.cwd) out.cwd = j.cwd;

    // The continuation summary Claude writes after a compaction: a `user`
    // record flagged `isCompactSummary` (and `isVisibleInTranscriptOnly`), with
    // no `isMeta`. Nobody typed it. Read as a prompt it opened an exchange of
    // its own and satisfied the reader's "latest prompt is loaded" check while
    // the real prompt was still out of the window. It is the compaction's
    // content, so it reads like the opencode and codex markers: a collapsed
    // compaction step, 'partial' so it is never taken for an answer.
    if (j.type === 'user' && j.isCompactSummary) {
      const c = m.content;
      const summary = (typeof c === 'string' ? c : Array.isArray(c)
        ? c.filter((v) => v && v.type === 'text').map((v) => String(v.text || '')).join('\n\n') : '').trim();
      out.push({ role: 'assistant', ts, kind: 'partial',
        blocks: [{ type: 'compaction', ...capText(summary ? `Context compacted\n\n${summary}` : 'Context compacted') }] });
      continue;
    }

    const id = j.type === 'assistant' ? m.id || j.uuid : null;
    let msg = id ? byMsgId.get(id) : undefined;
    const fresh = !msg;
    if (!msg) {
      msg = { role: j.type, ts, blocks: [] };
      if (range?.reader && id) msg.messageId = `claude:${id}`;
      if (j.type === 'assistant') {
        // A turn the harness wrote for itself because the request failed
        // ("Login expired · Please run /login"). Its text reads like an answer;
        // this is what says it is not one.
        if (j.isApiErrorMessage) msg.error = String(j.error || 'api_error');
        if (m.model) { msg.model = m.model; out.model = m.model; }
        const u = m.usage;
        if (u) {
          msg.usage = {
            in: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            out: u.output_tokens || 0,
            cacheRead: u.cache_read_input_tokens || 0,
          };
        }
      }
    }

    const content = m.content;
    const items = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    for (const c of items) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text') {
        const raw = String(c.text || '');
        // Same rule as the queue path above: the envelope test runs on the raw
        // record, the reader is given the unwrapped text.
        const t = j.type === 'user' ? unwrapPasted(raw) : raw;
        if (!t.trim()) continue;
        // Injected environment/reminder blobs are not prompts — show them, but
        // as system so the conversation reads correctly (same rule the digest
        // uses to avoid counting them).
        // `[SYSTEM NOTIFICATION - NOT USER INPUT]` is how CLI 2.1.209 opens a
        // task-notification inside a SUB-AGENT's transcript, where the parent's
        // copy opens with the tag itself. It says so on the tin; without it in
        // this list the record reads as something the operator typed, and the
        // reader would open a new exchange with harness noise in the prompt band.
        if (j.type === 'user' && isHarnessText(raw)) {
          if (allowSubagent && forkEnd === null && raw.startsWith('<fork-boilerplate>')) {
            forkEnd = out.messages.length;
            if (range?.reader) { range.logicalStart = true; range.start = range.recordOffset; }
          }
          out.push({ role: 'system', ts, blocks: [textBlock('text', raw)] });
          continue;
        }
        msg.blocks.push(textBlock('text', t));
      } else if (c.type === 'thinking' && String(c.thinking || '').trim()) {
        msg.blocks.push(textBlock('thinking', c.thinking));
      } else if (c.type === 'tool_use') {
        const use = { type: 'tool_use', id: c.id, name: c.name || 'tool', ...capText(c.input) };
        msg.blocks.push(use);
        stitch.register(use, msg);
      } else if (c.type === 'tool_result') {
        // A screenshot a tool returned is an image after its result, not
        // base64 inside the result's text.
        const { text, images } = splitToolContent(c.content, j[RECORD_AT]);
        const res = {
          type: 'tool_result', id: c.tool_use_id,
          failed: !!c.is_error,
          ...capText(text),
        };
        if (!stitch.file(c.tool_use_id, res, images)) msg.blocks.push(res, ...images);
      } else if (embeddedImage(c)) {
        msg.blocks.push(imageBlock(j[RECORD_AT], embeddedImage(c)));
      }
    }

    // Full summaries and byte windows must report the same lifecycle state.
    if (m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence') {
      if (range?.reader) msg.kind = 'final';
      out.activity = 'waiting';
    }
    else if (m.stop_reason === 'tool_use' || items.some((c) => c?.type === 'thinking' || c?.type === 'tool_use')) out.activity = 'working';
    else if (j.type === 'user' && items.some((c) => c?.type === 'text' && !isHarnessText(String(c.text || '')))) out.activity = 'working';
    else if (j.type === 'assistant' && items.some((c) => c?.type === 'text')) out.activity = 'waiting';
    if (!msg.blocks.length) continue;
    if (fresh) {
      out.push(msg);
      if (id) byMsgId.set(id, msg);
    }
  }
  // A fork's inherited prelude goes now that the whole window has been read.
  // Only when the boilerplate was actually seen: a general-purpose sub-agent
  // inherits nothing and has none, and a fork whose boilerplate is outside this
  // window is better shown whole than shown empty.
  if (allowSubagent && forkEnd !== null && forkEnd > 0) {
    out.messages = out.messages.slice(forkEnd);
  }
  // Dropped at the end rather than never pushed: which path a queued prompt took
  // is not known until its dequeue or remove has been read. Anything still
  // pending when the window ends stays dropped — it is about to be dequeued, and
  // the message that follows is the copy the reader should have.
  if (out.messages.some((m) => m.superseded)) {
    out.messages = out.messages.filter((m) => !m.superseded);
  }
  for (const m of out.messages) delete m.superseded;
}

// Codex — $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
// Everything is under `payload`, and the same content appears in TWO streams:
// `response_item` (what was sent to/from the model) and `event_msg` (what the TUI
// showed). Reading both naively double-counts; reading only one loses content.
// Verified against a real 393-line rollout:
//
//   - every `event_msg/task_complete.last_agent_message` was byte-identical to
//     the preceding `response_item` assistant message. It is a POINTER to the
//     final answer, not an extra one — so it marks a message, never emits one.
//   - `event_msg/agent_message` (27) duplicated the assistant `response_item`s
//     exactly: ignored.
//   - `event_msg/agent_reasoning` held 4 readable texts that appear NOWHERE in
//     the `response_item` reasoning summaries, so both are read and deduped.
//     49 of 56 reasoning items carry only `encrypted_content` and no readable
//     summary at all; those are counted, not invented.
//   - web searches exist only as `event_msg/web_search_end` (no
//     `web_search_call` response item), so that is where they are read from.
//   - `info.last_token_usage` is PER TURN; `total_token_usage` is cumulative.
//     Both are used: the turn gets its own, the session header gets the total.
//   - the model is in `turn_context.model`, not in `session_meta`.
//
// GROUPING: an assistant TEXT opens a turn, and the tool calls that follow
// attach to it — so one row reads "text + 16 tool calls (exec_command,
// apply_patch, write_stdin)" the way the Hub's own viewer shows it, instead of
// 17 separate rows.
async function normalizeCodex(file, out, range, allowSubagent = false) {
  // Where this sub-agent's OWN conversation starts.
  //
  // A codex sub-agent is spawned with `fork_turns: "all"`, so its rollout opens
  // with the whole parent conversation copied into it — the operator's prompt,
  // the parent's earlier turns, the lot — and only then the task it was given.
  // Rendered whole, an expanded sub-agent shows the parent's history and reads
  // as if the child had done the parent's work. It is the file that says this,
  // not the renderer, so the fix is here: the boundary is the NEW_TASK post
  // addressed to this thread, and everything before it is somebody else's.
  //
  //   0  session_meta (this child)      ← its own header
  //   1  session_meta (the parent)      ┐
  //   …  developer/user messages        │ the forked conversation
  //  14  inter_agent_communication…     ┘
  //  15  agent_message  NEW_TASK → /root/pty_summary   ← the child's own start
  //  16… its reasoning, its tools, its answer
  let forkEnd = null;
  const stitch = makeStitcher();
  const seenThinking = new Set();
  let cur = null;      // the assistant turn being built
  let encrypted = 0;   // reasoning items with no readable summary
  const unpacked = new Map(); // exec call_id -> { code, calls: [{ id, name }] } it unpacked into
  let execSeq = 0;            // ids for scripts that came without one

  // Blocks attach to the open assistant turn; a user/system message closes it.
  const assistant = (ts) => {
    if (!cur) { cur = { role: 'assistant', ts, blocks: [] }; out.push(cur); }
    return cur;
  };
  const hasText = (m) => !!m && m.blocks.some((b) => b.type === 'text');

  for await (const j of jsonLines(file, range)) {
    const p = j.payload || {};
    const ts = j.timestamp ? Date.parse(j.timestamp) || undefined : undefined;

    if (j.type === 'session_meta') {
      // A sub-agent's rollout is refused as a SESSION view — it is an internal
      // thread, not the operator's conversation — but the sub-agent strip asks
      // for it deliberately, by an id it resolved from this pane's own roster.
      // Same file, two callers, one of which has the right to see it.
      if (!allowSubagent && (p.thread_source === 'subagent' || p.source?.subagent)) {
        const err = new Error('this rollout is an internal guardian/subagent thread, not the session');
        err.code = 'trace-not-user-conversation';
        throw err;
      }
      out.cwd = p.cwd || out.cwd;
      continue;
    }

    // One per user turn, and the only place the model is named.
    if (j.type === 'turn_context') {
      if (p.turn_id) out.nativeTurnId = p.turn_id;
      if (p.model) out.model = p.model;
      out.cwd = out.cwd || p.cwd || null;
      continue;
    }

    if (j.type === 'response_item') {
      if (p.type === 'message') {
        const text = Array.isArray(p.content) ? p.content.map((c) => (c && c.text) || '').join('') : '';
        if (!text.trim()) continue;
        if (p.role === 'assistant') {
          // A second text block means a new step, not an addition to this one.
          if (hasText(cur)) cur = null;
          assistant(ts).blocks.push(textBlock('text', text));
          continue;
        }
        // `developer` is the harness talking to the model (app context, skills,
        // permissions) — system, not something the operator typed. Codex also
        // wraps environment blobs as role:'user' text starting with '<'.
        const isEnv = p.role === 'developer' || isHarnessText(text);
        cur = null;
        // An image the operator attached travels in the same message.
        const images = isEnv ? [] : p.content.map(embeddedImage).filter(Boolean).map((img) => imageBlock(j[RECORD_AT], img));
        out.push({ role: isEnv ? 'system' : 'user', ts, blocks: [textBlock('text', text), ...images] });
      } else if (p.type === 'reasoning') {
        // One block per summary ENTRY, not the entries joined. The same texts
        // arrive as individual `agent_reasoning` events first, and a joined
        // string would never dedupe against them — this session had 11 distinct
        // reasoning texts and naive joining showed 16.
        const parts = Array.isArray(p.summary)
          ? p.summary.map((x) => String((x && x.text) || '')).filter((t) => t.trim())
          : [String(p.text || '')].filter((t) => t.trim());
        if (!parts.length) { encrypted++; continue; }
        for (const text of parts) {
          if (seenThinking.has(text.trim())) continue;
          seenThinking.add(text.trim());
          assistant(ts).blocks.push(textBlock('thinking', text));
        }
      } else if (p.type === 'agent_message') {
        // The task hand-off to THIS thread ends the forked prelude. Its payload
        // is encrypted, so there is nothing to render from it either way.
        if (allowSubagent && forkEnd === null && /Message Type:\s*NEW_TASK/.test(
          (Array.isArray(p.content) ? p.content : []).map((c) => String((c && c.text) || '')).join('\n'))) {
          forkEnd = out.messages.length;
          cur = null;
          if (range?.reader) { range.logicalStart = true; range.start = range.recordOffset; }
        }
        // Codex's sub-agent post. The parent's rollout carries one per child:
        //
        //   author: "/root/pty_summary"   recipient: "/root"
        //   "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/pty_summary\nPayload: …"
        //
        // and that is the authoritative "this sub-agent finished, and here is
        // what it handed back" — the same job Claude's `<task-notification>`
        // does. The study reported no terminal event for codex because it was
        // looking for `sub_agent_activity`, which CLI 0.149.1 does not emit at
        // all; this is what it emits instead. Kept as `system` so the reader
        // does not draw it and the strip can read it, exactly like Claude's.
        // Encrypted parts are dropped: the NEW_TASK a parent sends a child
        // carries its payload encrypted, so there is nothing to show.
        const parts = (Array.isArray(p.content) ? p.content : [])
          .map((c) => String((c && c.text) || ''))
          .filter((t) => t.trim());
        if (!parts.length) continue;
        const from = p.author ? `Sender: ${p.author}` : '';
        const text = parts.join('\n');
        out.push({ role: 'system', ts, blocks: [textBlock('text', text.includes('Sender:') ? text : `${from}\n${text}`)] });
      } else if (isCodeModeExec(p)) {
        // Never let one step take the whole trace down: it becomes a script.
        try {
          // One script, several tool calls: each becomes the call the classic
          // format writes, so the reader labels, groups and expands it the same.
          const id = typeof p.call_id === 'string' ? p.call_id : typeof p.id === 'string' ? p.id : `exec-${++execSeq}`;
          const made = codeModeUsesSafe(p.input);
          const uses = made && made.length
            ? made.map((u, i) => ({ type: 'tool_use', id: made.length === 1 ? id : `${id}:${i}`, name: u.name, ...capText(u.text) }))
            : [scriptUse(id, p.input)];
          const msg = assistant(ts);
          for (const use of uses) { msg.blocks.push(use); stitch.register(use, msg); }
          unpacked.set(id, { code: p.input, calls: uses.map((u) => ({ id: u.id, name: u.name })) });
        } catch {
          assistant(ts).blocks.push(scriptUse(`exec-${++execSeq}`, p.input));
        }
      } else if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'].includes(p.type)) {
        const use = { type: 'tool_use', id: p.call_id || p.id, name: p.name || p.type, ...capText(p.arguments ?? p.input) };
        const msg = assistant(ts);
        msg.blocks.push(use);
        stitch.register(use, msg);
      } else if (p.type === 'custom_tool_call_output' && (unpacked.has(p.call_id) || isCodeModeOutput(p) || typeof p.call_id !== 'string')) {
        try {
          // (A window can open between a script and its output, hence the shape
          // test; and an output with no usable id cannot be a classic call's.)
          const oid = typeof p.call_id === 'string' ? p.call_id : `exec-${++execSeq}`;
          const script = unpacked.get(oid);
          const calls = script ? script.calls : [{ id: oid, name: null }];
          let plan;
          try { plan = codeModeResults(p.output, script ? script.code : '', calls.length); } catch { plan = null; }
          if (!plan || !(plan.perCall || plan.script)) plan = { script: { text: '', images: [], failed: false }, wallMs: null };
          // By reference, never by value: the bytes are served by the trace image route.
          const images = (r) => r.images.map(({ src }) => embeddedImage({ type: 'input_image', image_url: src }))
            .filter(Boolean).map((img) => imageBlock(j[RECORD_AT], img));
          // A result filed next to its call, and the blocks that follow it after it.
          const place = (id, res, after) => { if (!stitch.file(id, res, after)) assistant(ts).blocks.push(res, ...after); };
          if (plan.perCall) {
            // The script said which output was whose: each call gets its own
            // output, failure and images. Images go as image blocks, never as
            // base64 text in a result, where search and digests would read it.
            calls.forEach((c, i) => {
              const r = plan.perCall[i];
              place(c.id, { type: 'tool_result', id: c.id, ...capText(r.text), ...(r.failed ? { failed: true } : {}),
                ...(calls.length === 1 && plan.wallMs != null ? { durationMs: plan.wallMs } : {}) }, images(r));
            });
          } else {
            // It did not: the calls show as made, and the combined output goes
            // once, on the script that printed it, rather than on a guess.
            const r = plan.script;
            const sid = `${oid}:script`;
            const res = { type: 'tool_result', id: sid, ...capText(r.text), ...(r.failed ? { failed: true } : {}),
              ...(plan.wallMs != null ? { durationMs: plan.wallMs } : {}) };
            for (const c of calls) place(c.id, { type: 'tool_result', id: c.id, text: '' }, []);
            const tail = [scriptUse(sid, script ? script.code : ''), res, ...images(r)];
            const last = calls[calls.length - 1].id;
            let anchor = null;
            for (let k = out.messages.length - 1; k >= 0 && !anchor; k--) {
              const at = out.messages[k].blocks.findIndex((b) => b.type === 'tool_result' && b.id === last);
              if (at !== -1) anchor = [out.messages[k], at];
            }
            if (anchor) anchor[0].blocks.splice(anchor[1] + 1, 0, ...tail);
            else assistant(ts).blocks.push(...tail);
          }
        } catch {
          assistant(ts).blocks.push({ type: 'tool_result', id: `exec-${++execSeq}`, text: '' });
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        // A classic `view_image` answers with an input_image part: an image
        // block after the result, never base64 in its text.
        const { text, images } = splitToolContent(p.output, j[RECORD_AT]);
        const res = { type: 'tool_result', id: p.call_id, ...capText(text) };
        if (!stitch.file(res.id, res, images)) assistant(ts).blocks.push(res, ...images);
      }
      continue;
    }

    if (j.type === 'event_msg') {
      if (p.type === 'task_started') {
        out.nativeTurnId = p.turn_id || null; cur = null;
        if (range?.reader) out.push({ role: 'system', ts, blocks: [], event: { type: 'task-start', text: '' } });
      }
      if (p.type === 'token_count') {
        const info = p.info || {};
        const tot = info.total_token_usage;
        if (tot) {
          out.usage = {
            in: Math.max(0, (tot.input_tokens || 0) - (tot.cached_input_tokens || 0)),
            out: tot.output_tokens || 0,
            cacheRead: tot.cached_input_tokens || 0,
          };
        }
        // Per-turn cost belongs on the turn it paid for.
        const last = info.last_token_usage;
        if (last && cur && !cur.usage) {
          cur.usage = {
            in: Math.max(0, (last.input_tokens || 0) - (last.cached_input_tokens || 0)),
            out: last.output_tokens || 0,
            cacheRead: last.cached_input_tokens || 0,
          };
        }
      } else if (p.type === 'agent_reasoning') {
        // Readable reasoning the response_item stream encrypted away.
        const text = String(p.text || p.message || '');
        if (text.trim() && !seenThinking.has(text.trim())) {
          seenThinking.add(text.trim());
          assistant(ts).blocks.push(textBlock('thinking', text));
        }
      } else if (p.type === 'web_search_end') {
        // The only record of a web search in this format.
        const msg = assistant(ts);
        const use = { type: 'tool_use', id: p.call_id, name: 'web_search', ...capText(p.query || (p.action && p.action.url) || '') };
        msg.blocks.push(use);
        stitch.register(use, msg);
        const res = { type: 'tool_result', id: p.call_id, ...capText(p.results) };
        if (!stitch.file(res.id, res)) msg.blocks.push(res);
      } else if (p.type === 'task_complete') {
        if (p.turn_id) out.nativeTurnId = p.turn_id;
        if (range?.reader) {
          out.push({ role: 'system', ts, blocks: [], event: { type: 'task-complete', text: String(p.last_agent_message || '') } });
          out.activity = 'waiting'; out.taskOpen = false; cur = null;
          continue;
        }
        // In every task of the rollout I checked, `last_agent_message` was
        // byte-identical to the preceding assistant message — a POINTER to the
        // final answer, so marking it is right and emitting it would duplicate.
        // But don't bet the content on that: if it genuinely differs, it is an
        // answer we have not shown, so show it.
        const text = String(p.last_agent_message || '').trim();
        if (text) {
          let marked = null;
          for (let i = out.messages.length - 1; i >= 0; i--) {
            const m = out.messages[i];
            if (m.role === 'assistant' && hasText(m)) { marked = m; break; }
          }
          const shown = marked ? marked.blocks.filter((b) => b.type === 'text').map((b) => b.text.trim()) : [];
          // A capped block only holds a prefix, so compare as a prefix there.
          if (marked && shown.some((t) => t === text || (t.length >= VIEW_BLOCK_CAP && text.startsWith(t)))) {
            marked.kind = 'final';
          } else if (range && range.danglingTaskComplete === 'ignore') {
            // This window had to cut a task in half (one bigger than the growth
            // ceiling), so the answer this event points at is in a window we did
            // not read — where it is already rendered, and already marked. A
            // pointer to something outside the window is not an answer; emitting
            // it here would show the reader a copy of a turn that occurs once.
            cur = null;
          } else {
            cur = null;
            out.push({ role: 'assistant', kind: 'final', ts, blocks: [textBlock('text', text)] });
          }
        }
        cur = null;
      } else if (p.type === 'turn_aborted' || p.type === 'thread_rolled_back') {
        cur = null;
      }
      // Did this window's last task close inside it? That is what decides
      // whether its final answer is really final — see oneWindow.
      if (p.type === 'task_started') { out.taskOpen = true; out.activity = 'working'; }
      else if (p.type === 'task_complete' || p.type === 'turn_aborted') { out.taskOpen = false; out.activity = 'waiting'; }
      continue;
    }
  }
  if (encrypted) out.note = `${encrypted} reasoning step${encrypted === 1 ? '' : 's'} were encrypted by the model and carry no readable text`;
  // …and drop it, now that the whole file has been read. Only when a boundary
  // was found: a sub-agent spawned without a fork, or one whose hand-off is
  // outside this window, is better shown whole than shown empty.
  if (allowSubagent && forkEnd !== null && forkEnd > 0) {
    out.messages = out.messages.slice(forkEnd);
  }

}

// OpenClaw — already close to STS: {type:'message', message:{role,content,usage}}
async function normalizeOpenClaw(file, out, range) {
  const stitch = makeStitcher();
  for await (const j of jsonLines(file, range)) {
    if (j.type !== 'message' || !j.message) continue;
    const m = j.message;
    const ts = j.timestamp ? Date.parse(j.timestamp) || undefined : undefined;
    const msg = { role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', ts, blocks: [] };
    const u = m.usage;
    if (u) msg.usage = { in: Math.max(0, (u.input || 0) - (u.cacheRead || 0)), out: u.output || 0, cacheRead: u.cacheRead || 0 };

    if (typeof m.content === 'string') {
      if (m.content.trim()) msg.blocks.push(textBlock('text', m.content));
    } else if (Array.isArray(m.content)) {
      for (const c of m.content) {
        if (!c || typeof c !== 'object') continue;
        if (typeof c.type === 'string' && /tool/i.test(c.type)) {
          if (/result|output/i.test(c.type)) {
            const res = { type: 'tool_result', id: c.toolCallId || c.id, ...capText(flattenToolContent(c.output ?? c.content ?? c.text)) };
            if (!stitch.file(res.id, res)) msg.blocks.push(res);
          } else {
            const use = { type: 'tool_use', id: c.id, name: c.name || c.toolName || 'tool', ...capText(c.input) };
            msg.blocks.push(use);
            stitch.register(use, msg);
          }
        } else if (c.type === 'thinking' && String(c.thinking || c.text || '').trim()) {
          msg.blocks.push(textBlock('thinking', c.thinking || c.text));
        } else if (c.text) {
          msg.blocks.push(textBlock('text', c.text));
        }
      }
    }
    if (msg.blocks.length) out.push(msg);
  }
}

async function normalizePi(file, out, range) {
  const stitch = makeStitcher();
  for await (const j of jsonLines(file, range)) {
    if (j.type === 'session') { out.cwd = j.cwd || out.cwd; out.sessionId = out.sessionId || j.id; continue; }
    if (j.type === 'model_change') { out.model = j.modelId || out.model; continue; }
    if (j.type !== 'message' || !j.message) continue;
    const m = j.message;
    if (m.role === 'system') continue;
    if (m.role === 'toolResult') {
      // An image a tool returned (pi's read of a .png) follows its result.
      const { text, images } = splitToolContent(m.content, j[RECORD_AT]);
      const res = { type: 'tool_result', id: m.toolCallId, ...capText(text), failed: !!m.isError };
      if (!stitch.file(res.id, res, images)) out.push({ role: 'assistant', blocks: [res, ...images] });
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const msg = { role: m.role, ts: j.timestamp ? Date.parse(j.timestamp) || undefined : undefined, blocks: [] };
    if (m.model) { msg.model = m.model; out.model = m.model; }
    if (m.usage) msg.usage = { in: (m.usage.input || 0) + (m.usage.cacheWrite || 0), out: m.usage.output || 0, cacheRead: m.usage.cacheRead || 0 };
    for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]) {
      if (c.type === 'toolCall') { const use = { type: 'tool_use', id: c.id, name: c.name || 'tool', ...capText(c.arguments) }; msg.blocks.push(use); stitch.register(use, msg); }
      else if (embeddedImage(c)) msg.blocks.push(imageBlock(j[RECORD_AT], embeddedImage(c)));
      else if (c.type === 'thinking' && c.thinking) msg.blocks.push(textBlock('thinking', c.thinking));
      else if (c.type === 'text' && c.text) msg.blocks.push(textBlock('text', c.text));
    }
    if (msg.blocks.length) out.push(msg);
  }
}

// STS (Session Trace Simple Format) — what share-session.mjs emits for the
// converted harnesses, so accepted bundles from hermes/opencode/openclaw come
// back through this one reader.
async function normalizeSts(file, out, range) {
  const stitch = makeStitcher();
  for await (const j of jsonLines(file, range)) {
    if (j.type === 'session') {
      out.harnessLabel = label(j.harness) || out.harnessLabel;
      out.sessionId = j.id || out.sessionId;
      out.title = j.name || out.title; // the sender's name for the session
      continue;
    }
    if (j.type !== 'message' || !j.message) continue;
    const m = j.message;
    const msg = {
      role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : m.role === 'tool' ? 'assistant' : 'user',
      ts: typeof m.timestamp === 'number' ? m.timestamp : undefined,
      blocks: [],
    };
    if (m.role === 'tool') {
      const res = { type: 'tool_result', id: m.toolCallId, ...capText(m.content) };
      if (stitch.file(m.toolCallId, res)) continue;
      msg.blocks.push(res);
    } else if (String(m.content || '').trim()) {
      msg.blocks.push(textBlock('text', m.content));
    }
    for (const t of m.toolCalls || []) {
      const use = { type: 'tool_use', id: t.id, name: t.function?.name || 'tool', ...capText(t.function?.arguments) };
      msg.blocks.push(use);
      stitch.register(use, msg);
    }
    if (msg.blocks.length) out.push(msg);
  }
}

// fx — one `history_turn_committed` event is a WHOLE exchange: the prompt, the
// tool steps that ran, and the final answer. So each committed line expands into
// a user message followed by the assistant turn that answered it, which is the
// shape every other harness already produces.
async function normalizeFx(file, out, range) {
  const stitch = makeStitcher();
  for await (const j of jsonLines(file, range)) {
    const p = j.payload || {};
    const ts = j.timestamp_ms || undefined;

    if (j.kind === 'session_started') {
      out.cwd = p.workspace_root || out.cwd;
      out.sessionId = out.sessionId || p.id || null;
      continue;
    }
    if (j.kind === 'workspace_rebound') { out.cwd = p.workspace_root || out.cwd; continue; }
    if (j.kind !== 'history_turn_committed') continue;

    // Cumulative session totals, reassigned on every commit — the last one is
    // the session's usage. fx reports no cache-read figure.
    if (typeof p.total_input_tokens === 'number' || typeof p.total_output_tokens === 'number') {
      out.usage = { in: p.total_input_tokens || 0, out: p.total_output_tokens || 0, cacheRead: 0 };
    }

    const turn = p.turn || {};
    // A compaction marker replaces earlier turns with a summary. It has no user
    // turn; showing the summary keeps a compacted session readable.
    if (turn.kind === 'compacted_summary') {
      const summary = fxText(turn.summary);
      // 'partial' keeps markFinalTurns from presenting a compaction summary as
      // the model's answer to the prompt above it.
      if (summary.trim()) out.push({ role: 'assistant', ts, kind: 'partial', blocks: [textBlock('text', summary)] });
      continue;
    }

    const prompt = fxText(turn.user && turn.user.text);
    if (prompt.trim()) out.push({ role: 'user', ts, blocks: [textBlock('text', prompt)] });

    const msg = { role: 'assistant', ts, blocks: [] };
    const ex = turn.execution || {};
    for (const step of Array.isArray(ex.tool_steps) ? ex.tool_steps : []) {
      const said = fxText(step && step.assistant);
      if (said.trim()) msg.blocks.push(textBlock('text', said));
      for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
        if (!call) continue;
        const use = { type: 'tool_use', id: fxText(call.id), name: fxText(call.name) || 'tool', ...capText(fxValue(call.arguments_json)) };
        msg.blocks.push(use);
        stitch.register(use, msg);
      }
      // A step can hold SEVERAL calls, and the reader groups a result with the
      // call it directly follows. Appending results after all the calls would
      // hand every result to the last one, so file each beside its own call.
      for (const res of Array.isArray(step.tool_results) ? step.tool_results : []) {
        if (!res) continue;
        const id = fxText(res.tool_call_id);
        const block = { type: 'tool_result', id, ...capText(fxValue(res.output)) };
        if (!stitch.file(id, block)) msg.blocks.push(block);
      }
    }
    // `interrupted` and `background_command` turns may carry partial text; it is
    // still what the model said, and the turn simply has no 'final' answer.
    const answer = fxText(turn.assistant);
    if (answer.trim()) msg.blocks.push(textBlock('text', answer));
    // Only an `assistant` turn completed. `interrupted` and `background_command`
    // can carry text, but it is what the model had got to — not an answer.
    if (turn.kind !== 'assistant') msg.kind = 'partial';
    if (msg.blocks.length) out.push(msg);
  }
}

// ---------- SQLite harnesses ----------
// One conversation, selected by id. NEVER copy the db: opencode's holds
// account.access_token / refresh_token (spec §6). Read-only, off the hot path.
function normalizeOpencodeDb(dbPath, sessionId, out) {
  if (!DatabaseSync) { const e = new Error('node:sqlite unavailable'); e.code = 'unsupported-harness'; throw e; }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const s = db.prepare('select * from session where id = ?').get(sessionId);
    if (!s) return;
    out.cwd = s.directory || null;
    out.usage = { in: s.tokens_input || 0, out: s.tokens_output || 0, cacheRead: s.tokens_cache_read || 0 };
    out.title = s.title || out.title;
    // `model` is a JSON blob ({id, providerID, variant}), not a string — the id
    // is what belongs on the header chip.
    try { const mm = JSON.parse(s.model || 'null'); out.model = (mm && mm.id) || (typeof s.model === 'string' ? s.model : null); } catch { out.model = s.model || null; }
    const parts = db.prepare('select * from part where message_id = ? order by time_created');
    // Compaction is three records written in the same second: a user message
    // holding only a `compaction` part, the compaction agent's summary, and —
    // after an automatic one — the interrupted prompt replayed verbatim as a
    // plain user message. Read literally that is a prompt answered by the
    // summary, then the same prompt asked again. It is one turn with a marker.
    let marker = null;   // the compaction just pushed, awaiting its summary
    let markerHead = '';
    const see = opencodeTurns();
    for (const m of db.prepare('select * from message where session_id = ? order by time_created').all(sessionId)) {
      const md = parseJson(m.data);
      const ts = Number(m.time_created) || undefined;
      const rows = parts.all(m.id);
      const pds = rows.map((part) => parseJson(part.data));
      const shape = opencodeShape(pds);
      const kind = see(md, () => shape);
      if (kind === 'compaction') {
        const c = shape.compaction;
        const how = `${c.auto === false ? 'manual' : 'automatic'}${c.overflow ? ', context full' : ''}`;
        // 'partial' and no text block: markFinalTurns never takes it for an answer.
        markerHead = `Context compacted (${how})`;
        marker = { role: 'assistant', ts, kind: 'partial', blocks: [{ type: 'compaction', text: markerHead }] };
        out.push(marker);
        continue;
      }
      if (kind === 'summary') {
        // The summary is the compaction's content, not an answer: it goes under
        // the marker (collapsed), never as a text block of its own.
        const summary = pds.filter((pd) => pd.type === 'text' && pd.text?.trim()).map((pd) => pd.text).join('\n\n');
        if (!marker) {
          markerHead = 'Context compacted';
          marker = { role: 'assistant', ts, kind: 'partial', blocks: [] };
          out.push(marker);
        }
        marker.blocks = [{ type: 'compaction', ...capText(summary ? `${markerHead}\n\n${summary}` : markerHead) }];
        continue;
      }
      // An empty message (the turn the overflow cut off) is not a step.
      if (shape.empty) continue;
      // opencode's own resume message continues the turn above the marker.
      if (kind === 'resume') { marker = null; continue; }
      const msg = { role: md.role === 'assistant' ? 'assistant' : 'user', ts, blocks: [] };
      pds.forEach((pd, i) => {
        if (pd.type === 'text' && pd.text?.trim()) msg.blocks.push(textBlock('text', pd.text));
        else if (pd.type === 'reasoning' && (pd.text || pd.reasoning)) msg.blocks.push(textBlock('thinking', pd.text || pd.reasoning));
        else if (pd.type === 'tool') {
          const id = rows[i].id;
          msg.blocks.push({ type: 'tool_use', id, name: pd.tool || 'tool', ...capText(pd.state?.input ?? pd.input) });
          const res = pd.state?.output ?? pd.output;
          if (res != null) msg.blocks.push({ type: 'tool_result', id, ...capText(res) });
        }
      });
      marker = null;
      out.push(msg);
    }
  } finally { try { db.close(); } catch {} }
}

// hermes — flat content; `timestamp` is SECONDS. A row with tool_name set is a
// tool interaction, which we render as a call + its result so it collapses into
// the same tool group as every other harness.
function normalizeHermesDb(dbPath, sessionId, out) {
  if (!DatabaseSync) { const e = new Error('node:sqlite unavailable'); e.code = 'unsupported-harness'; throw e; }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const s = db.prepare('select * from sessions where id = ?').get(sessionId);
    if (!s) return;
    out.cwd = s.cwd || null;
    out.title = s.title || out.title;
    out.usage = { in: s.input_tokens || 0, out: s.output_tokens || 0, cacheRead: s.cache_read_tokens || 0 };
    const rows = db.prepare('select * from messages where session_id = ? order by timestamp').all(sessionId);
    for (const m of rows) {
      const ts = m.timestamp != null ? Math.round(Number(m.timestamp) * 1000) : undefined;
      if (m.tool_name) {
        out.push({
          role: 'assistant', ts,
          blocks: [
            { type: 'tool_use', id: `t${m.id}`, name: m.tool_name, ...capText('{}') },
            { type: 'tool_result', id: `t${m.id}`, ...capText(m.content) },
          ],
        });
        continue;
      }
      const text = String(m.content || '');
      if (!text.trim()) continue;
      out.push({
        role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
        ts, blocks: [textBlock('text', text)],
      });
    }
  } finally { try { db.close(); } catch {} }
}

// ---------- shared helpers ----------
// A tool's output with its embedded images taken out: the text, and an image
// block (a ref, never the data) per image, in order.
function splitToolContent(value, offset) {
  if (!Array.isArray(value)) {
    const img = embeddedImage(value);
    return img ? { text: '', images: [imageBlock(offset, img)] } : { text: flattenToolContent(value), images: [] };
  }
  const images = [];
  const rest = [];
  for (const c of value) {
    const img = embeddedImage(c);
    if (img) images.push(imageBlock(offset, img)); else rest.push(c);
  }
  return { text: flattenToolContent(rest), images };
}

// "harness" is a bare string on an STS session line but an OBJECT
// ({id,name,version}) in a bundle manifest. Both reach harnessLabel, which the
// pane header renders directly — and React throws on an object child. Coerce.
function label(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  return v.name || v.id || null;
}

// Tool results arrive as a string, a content-block array, or an object.
function flattenToolContent(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((c) => (typeof c === 'string' ? c : c && typeof c.text === 'string' ? c.text : JSON.stringify(c))).join('\n');
  }
  if (typeof value === 'object' && typeof value.text === 'string') return value.text;
  return JSON.stringify(value, null, 2);
}

// Bundles have no session record telling us the harness, so sniff the first
// lines — same trick as the Hub's detect.ts / sniffTraceHarness.
// This is now on the path of EVERY window request (it decides whether the trace
// can be seeked at all), so the answer is remembered rather than re-read off the
// bucket each time. Briefly, though: a path is not permanently one format — a
// bundle ref can be re-imported with a different harness underneath it.
const harnessMemo = new Map(); // path -> { at, harness }
const HARNESS_TTL = 60_000;
async function sniffHarness(file) {
  const hit = harnessMemo.get(file);
  if (hit && Date.now() - hit.at < HARNESS_TTL) return hit.harness;
  const found = await sniffHarnessUncached(file);
  if (found) {
    if (harnessMemo.size > 200) harnessMemo.clear();
    harnessMemo.set(file, { at: Date.now(), harness: found });
  }
  return found;
}

async function sniffHarnessUncached(file) {
  const relative = path.relative(piRoot(), path.resolve(file));
  if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) return 'pi';
  let n = 0;
  for await (const j of jsonLines(file)) {
    if (j.type === 'session' && j.harness) return 'sts';
    // Every fx event has a `payload`, so it must be recognised before codex's
    // bare-payload test claims it. `log_generation` + `event_id` are fx's own.
    if (j.kind && j.event_id && j.log_generation !== undefined) return 'fx';
    if (j.type === 'session_meta' || j.payload) return 'codex';
    if (j.type === 'file-history-snapshot' || ((j.type === 'user' || j.type === 'assistant') && j.message)) return 'claude';
    if (j.type === 'message' && j.message) return 'openclaw';
    if (++n >= 8) break;
  }
  return null;
}

function newTrace(harness, range) {
  const t = {
    harness, harnessLabel: HARNESS_LABEL[harness] || harness, sessionId: null, title: '', model: null, cwd: null,
    firstTs: 0, lastTs: 0, usage: null, usageSum: null, source: null, sharedBy: null, note: null, messages: [],
    push(msg) {
      if (this.nativeTurnId) msg.nativeTurnId = this.nativeTurnId;
      if (range?.reader && !msg.id) msg.id = `${harness}:${range.recordOffset ?? range.from}:${range.recordPart++ || 0}`;
      if (this.messages.length >= VIEW_MAX_MESSAGES) { this.truncated = true; return; }
      if (msg.ts) {
        if (!this.firstTs || msg.ts < this.firstTs) this.firstTs = msg.ts;
        if (msg.ts > this.lastTs) this.lastTs = msg.ts;
      }
      // Claude and OpenClaw record usage per assistant message and nowhere else,
      // so the session total has to be summed here. Safe against the duplicate
      // message.id lines because usage lands only on the first one.
      const u = msg.usage;
      if (u) {
        const s = this.usageSum || (this.usageSum = { in: 0, out: 0, cacheRead: 0 });
        s.in += u.in || 0; s.out += u.out || 0; s.cacheRead += u.cacheRead || 0;
      }
      this.messages.push(msg);
    },
  };
  return t;
}

/**
 * Mark the last assistant turn before each user turn as the answer to it.
 *
 * The Hub's viewer draws this one differently — an accent rule down its left
 * edge — because in a long agent turn it is the only message written FOR the
 * reader; the rest are the agent narrating its way there. Codex names it itself
 * (`task_complete`), but the rule generalises to every harness, so it is derived
 * here rather than per-format. One reverse pass: an assistant text turn is final
 * if no later assistant text turn precedes the next user turn.
 */
function markFinalTurns(out) {
  const ms = out.messages;
  let laterAnswer = false;
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (m.role === 'user') { laterAnswer = false; continue; }
    if (m.role !== 'assistant') continue;
    if (!m.blocks.some((b) => b.type === 'text')) continue;
    // A normalizer that already labelled the turn knows something this pass
    // cannot see — that the turn was interrupted, or is a compaction summary.
    if (!laterAnswer && !m.kind) m.kind = 'final';
    laterAnswer = true;
  }
}

async function parseTraceFile(harness, file, sessionId, range = null, allowSubagent = false) {
  const out = newTrace(harness, range);
  out.sessionId = sessionId || null;
  switch (harness) {
    case 'claude': await normalizeClaude(file, out, range, allowSubagent); break;
    case 'codex': await normalizeCodex(file, out, range, allowSubagent); break;
    case 'pi': await normalizePi(file, out, range); break;
    case 'openclaw': await normalizeOpenClaw(file, out, range); break;
    case 'fx': await normalizeFx(file, out, range); break;
    case 'sts': await normalizeSts(file, out, range); break;
    case 'opencode': normalizeOpencodeDb(file, sessionId, out); break;
    case 'hermes': normalizeHermesDb(file, sessionId, out); break;
    case 'antigravity': normalizeAgyDb(file, out); break;
    default: { const e = new Error(`no trace reader for '${harness}'`); e.code = 'unsupported-harness'; throw e; }
  }
  // A harness that reports its own session total (codex's cumulative
  // token_count, the db-backed session rows) wins; otherwise use the sum of the
  // per-turn numbers.
  if (!out.usage) out.usage = out.usageSum;
  if (!range?.reader) markFinalTurns(out);
  return out;
}

// Everything a response says about the trace itself, as opposed to the turns in
// it. Shared by pages, windows and the summary so the three can't drift.
function headOf(parsed) {
  return {
    harness: parsed.harness, harnessLabel: parsed.harnessLabel, sessionId: parsed.sessionId,
    title: parsed.title, model: parsed.model, cwd: parsed.cwd,
    firstTs: parsed.firstTs, lastTs: parsed.lastTs, usage: parsed.usage,
    source: parsed.source, sharedBy: parsed.sharedBy, note: parsed.note || null,
    truncated: !!parsed.truncated,
    activity: parsed.activity || null,
  };
}

function pageOf(parsed, offset, limit) {
  const total = parsed.messages.length;
  // Indices of the operator's own prompts, for the pane's prompt navigator.
  // Sent whole rather than per page: jumping to the next prompt must work
  // before the page holding it has been fetched.
  const userTurns = [];
  for (let i = 0; i < total; i++) if (parsed.messages[i].role === 'user') userTurns.push(i);
  // A negative offset reads from the END — what any surface showing the tail of
  // a conversation wants (the Overview card, RENDER mode) without first making a
  // round trip just to learn `total`.
  const off = offset | 0;
  const from = off < 0 ? Math.max(0, total + off) : Math.max(0, Math.min(off, total));
  const to = Math.min(total, from + Math.max(1, Math.min(limit | 0 || 200, 500)));
  return {
    ...headOf(parsed),
    total, offset: from, limit: to - from,
    userTurns,
    turns: parsed.messages.slice(from, to),
  };
}

// ---------- windows: open at the END, page backwards ----------
// Index-mode paging (above) can only answer "turns 400–600" after the whole file
// has been normalized, because nothing else knows where turn 400 is. That is the
// wrong bargain for a reader that opens on the last exchange: on a 19 MB
// transcript it spends a full read + parse before the first pixel, and it spends
// it again every time the file changes underneath (a working agent rewrites the
// memo key on every append).
//
// A window is a BYTE RANGE of the transcript, parsed by the same normalizers,
// with line-aligned cursors handed back to the caller. `tail` reads the last
// WINDOW_BYTES; `before: <start we just gave you>` reads the stretch in front of
// it; `after: <end>` picks up whatever the agent has written since. Windows abut
// exactly, so a reader can stitch them into one conversation with no gaps and no
// repeats — and never pays for the part of the trace nobody scrolled to.
const WINDOWABLE = new Set(['claude', 'codex', 'pi', 'openclaw', 'sts']);
const WINDOW_BYTES = 384 * 1024;         // default span (see the PR for the measurements)
const WINDOW_MIN_BYTES = 32 * 1024;
const WINDOW_MAX_BYTES = 8 * 1024 * 1024; // a single window can't cost more than this
// Grow the span until at least this many turns are in it — a floor against
// opening on a stub, NOT a target. It is deliberately low, and growth doubles
// rather than quadruples: a codex rollout packs ~20 turns into 384 KB, and
// insisting on 30 grew that window to 1.5 MB and the response to 591 KB, which
// is the whole-file cost this exists to avoid. Measured on `finetuning boy`
// (2 MB rollout): 384 KB = 19 turns / 135 KB, 1.5 MB = 75 turns / 591 KB.
const WINDOW_MIN_TURNS = 12;
const clampN = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function windowOf(parsed, cur) {
  return {
    ...headOf(parsed),
    // `firstTs`, `usage` and `note` describe the WHOLE conversation. A window
    // that doesn't span the whole file knows none of them, and reporting its own
    // first line as the start of the session, its own tokens as the session's
    // bill, or its own count of encrypted reasoning steps as the session's,
    // would be a confident lie — the last one visibly so, since it would change
    // every time you scrolled. The summary pass fills them in.
    firstTs: cur.atStart ? parsed.firstTs : 0,
    usage: cur.atStart && cur.atEnd ? parsed.usage : null,
    note: cur.atStart && cur.atEnd ? parsed.note || null : null,
    total: null,
    userTurns: null,
    turns: parsed.messages,
    window: cur,
  };
}

// The whole-trace facts a window can't know: how many turns there are, where the
// prompts are, what the session cost. One full parse, memoized like any other —
// the reader asks for it AFTER it has painted, so it never delays the first view.
function summaryOf(parsed) {
  const userTurns = [];
  for (let i = 0; i < parsed.messages.length; i++) if (parsed.messages[i].role === 'user') userTurns.push(i);
  return { ...headOf(parsed), total: parsed.messages.length, userTurns };
}

// A window that stops mid-conversation must not call its last assistant turn the
// final answer — it isn't one; the window simply ran out.
function unmarkTrailingFinal(parsed) {
  const ms = parsed.messages;
  for (let i = ms.length - 1; i >= 0; i--) {
    if (ms[i].role === 'user') break;
    if (ms[i].kind === 'final') delete ms[i].kind;
  }
}

// ---------- codex: windows are cut at task boundaries ----------
// A byte window is sound for a format whose lines stand alone. Codex's do not:
// `event_msg/task_complete` POINTS BACK at the assistant message it marks, and
// `agent_reasoning` is deduped against reasoning items earlier in the same turn.
// Cut the file anywhere and those references dangle — and a dangling
// `task_complete` does not degrade, it INVENTS: `normalizeCodex` cannot find the
// answer, so it pushes a verbatim second copy of it. Measured on a real 4.8 MB
// rollout at 128 KB windows: 955 stitched turns against the full parse's 953,
// two answers shown twice.
//
// Two things make it right, and it is worth being precise about which does what,
// because a review found the code claiming more than it delivers.
//
//  1. A window PREFERS to begin at a `task_started` line. When the window holds
//     one, the task it opens — with its answer, its reasoning and its token
//     count — lands whole, and the turn grouping is not split at the seam.
//  2. When it holds none (any window smaller than the task it lands in, which at
//     64 KB is most of them), the window is cut mid-task anyway, and what keeps
//     the output correct is that a `task_complete` whose answer is NOT in this
//     window is treated as a marker only — see `danglingTaskComplete`. That
//     fallback is load-bearing, not a corner case.
//
// Measured over every rollout on this Space: 339 `task_started`, 333
// `task_complete`, no `task_complete` outside a started task, largest task
// 768 KB. Stitching every window back together reproduces the full parse exactly
// — turns, blocks and `final` accents — at 64 KB, 128 KB and 384 KB.
const TASK_MARK = '"task_started"';

/** Byte offset of the first `task_started` line at or after `buf`'s first whole
 *  line, or -1 if this window holds none. `base` is the file offset of buf[0]. */
function codexTaskStart(buf, base, firstLine) {
  let i = firstLine;
  while (i < buf.length) {
    let nl = buf.indexOf(0x0a, i);
    if (nl < 0) nl = buf.length;
    // Cheap filter first: parsing every line of every window to find a boundary
    // would cost as much as the parse itself.
    if (buf.includes(TASK_MARK, i) && buf.indexOf(TASK_MARK, i) < nl) {
      let j = null;
      try { j = JSON.parse(buf.toString('utf8', i, nl)); } catch { j = null; }
      if (j && j.type === 'event_msg' && j.payload && j.payload.type === 'task_started') return base + i;
    }
    i = nl + 1;
  }
  return -1;
}

/** Where a window's first whole line begins inside `buf`. */
function firstWholeLine(buf, aligned) {
  if (aligned) return 0;
  const nl = buf.indexOf(0x0a);
  return nl < 0 ? buf.length : nl + 1;
}

async function oneWindow(harness, file, sessionId, range, size, prebuilt, allowSubagent = false) {
  let taskAligned = false;
  if (prebuilt) range.buf = prebuilt;
  if (harness === 'codex' && range.from > 0 && !range.reader && !range.forward) {
    // Read once, align, then parse the same bytes — `range.buf` keeps this to a
    // single read of the window.
    const buf = range.buf || await rangeBuf(file, range.from, range.to);
    const at = codexTaskStart(buf, range.from, firstWholeLine(buf, range.aligned));
    if (at >= 0) {
      range.buf = buf.subarray(at - range.from);
      range.from = at;
      range.aligned = true;
      taskAligned = true;
    } else {
      range.buf = buf;
      // No boundary in reach: this window cuts a task in half, so a
      // `task_complete` inside it may point at an answer we cannot see. Tell the
      // normalizer to treat it as a marker only — pointing at something outside
      // the window is not a reason to invent a copy of it.
      range.danglingTaskComplete = 'ignore';
    }
  }
  if (range.forward && !range.reader) range.danglingTaskComplete = 'ignore';
  const parsed = await parseTraceFile(harness, file, sessionId, range, allowSubagent);
  const start = range.start ?? range.from;
  const end = range.end ?? range.to;
  // Having READ to the end of the file is what makes this the end of the
  // conversation. `end` can legitimately stop short of `size` — a line the agent
  // is halfway through writing, or one a killed writer left broken — and taking
  // that as "there is more to come" would deny the last answer its accent
  // forever. The cursor still stops in front of the fragment, so the next
  // `after: end` picks it up if it ever becomes whole.
  const atEnd = range.to >= size;
  // Withhold the "final answer" accent only from a window that cannot know
  // whether the answer is final. For codex that is precisely a window whose last
  // task is still open at its edge — a closed task's answer is named by the
  // harness itself. For the line-oriented formats it is any window that does not
  // reach the end of the file, since "final" there means "no later answer before
  // the next prompt", and the next prompt may be in the window after this one.
  const openEdge = harness === 'codex' ? !!parsed.taskOpen : true;
  if (!range.reader && !atEnd && openEdge) unmarkTrailingFinal(parsed);
  return { parsed, cur: { mode: 'bytes', start, end, atStart: start <= 0 || !!range.logicalStart, atEnd } };
}

async function readWindow(harness, file, sessionId, size, req, allowSubagent = false) {
  const bytes = clampN(Math.trunc(req.bytes) || WINDOW_BYTES, WINDOW_MIN_BYTES, WINDOW_MAX_BYTES);
  const min = clampN(Math.trunc(req.min) || WINDOW_MIN_TURNS, 1, 500);
  const cursor = clampN(Math.trunc(req.cursor) || 0, 0, size);

  if (req.at === 'after') {
    if (req.version === 2) {
      // Forward paging is continuous, including after a long absence. Extend
      // only to finish an oversized record, never to skip a backlog.
      for (let span = bytes; ; span = Math.min(span * 2, WINDOW_MAX_BYTES)) {
        const to = Math.min(size, cursor + span);
        const w = await oneWindow(harness, file, sessionId,
          { from: cursor, to, aligned: true, eof: to >= size, reader: true, forward: true }, size, undefined, allowSubagent);
        if (w.cur.end > cursor || to >= size || span >= WINDOW_MAX_BYTES) {
          if (w.cur.end === cursor && to < size) w.cur.blocked = true;
          return w;
        }
      }
    }
    // A pane left open while the agent wrote megabytes: don't try to catch up in
    // one window. Hand back the tail and flag the gap, so the reader replaces
    // what it holds instead of splicing a hole into the middle of it.
    if (size - cursor > WINDOW_MAX_BYTES) {
      const w = await readWindow(harness, file, sessionId, size, { at: 'tail', bytes, min }, allowSubagent);
      return { ...w, cur: { ...w.cur, gap: true } };
    }
    return oneWindow(harness, file, sessionId, { from: cursor, to: size, aligned: true, eof: true, forward: true }, size, undefined, allowSubagent);
  }

  const to = req.at === 'before' ? cursor : size;
  const eof = to >= size;
  // Turns vary wildly in size — one window can hold 200 of them or one 300 KB
  // tool result. Grow the span until it holds a readable number of turns, or
  // until it reaches the start of the file / the per-window ceiling.
  //
  // Growing EXTENDS the buffer downwards rather than reading the wider span from
  // scratch: doubling and re-reading turned one response into 384K + 768K + 1.5M
  // + 3M of reads (5.76 MB for a single window, and 28 MB to page a 19 MB file
  // back to its start — more bytes than the file has). On the bucket this
  // reader exists for, those are the expensive ones.
  let span = bytes;
  let buf = null;
  let bufFrom = to;
  for (;;) {
    const from = Math.max(0, to - span);
    if (from < bufFrom) {
      const head = await rangeBuf(file, from, bufFrom);
      buf = buf && buf.length ? Buffer.concat([head, buf]) : head;
      bufFrom = from;
    }
    const w = await oneWindow(harness, file, sessionId, { from, to, aligned: from === 0, eof, reader: req.version === 2 }, size, buf, allowSubagent);
    if (w.parsed.messages.length >= min || w.cur.atStart || span >= WINDOW_MAX_BYTES) {
      // A window that consumed nothing at all has hit a single line longer than
      // the ceiling (a file-history blob), and no amount of asking again will
      // get past it. Say that, rather than let the reader conclude it has
      // reached the beginning of the conversation.
      if (w.cur.start >= to && to > 0) w.cur.blocked = true;
      return w;
    }
    span = Math.min(span * 2, WINDOW_MAX_BYTES);
  }
}

// Harnesses whose conversation lives in SQLite have no byte offsets to seek, and
// a bundle small enough not to matter doesn't need them. They answer the same
// shape with message INDICES as cursors: the reader treats a cursor as opaque.
const INDEX_WINDOW_TURNS = 100; // no bytes to seek: page by turns, as index mode always did
// A first-paint floor for the tail of an indexed source.
//
// `min` means two different things to the two window kinds. A byte window grows
// its span until it holds that many messages, so a small `min` buys a cheap
// first paint. An index window has no span to grow: the whole conversation is
// already parsed by the time we get here, and `min` only decides how many of
// those rows to hand back. Taking it literally is what made a cold reader on a
// database source show two transport records — one exchange — no matter how
// long the conversation was, and asking for fewer rows saved nothing, because
// the parse had already happened.
//
// So on a TAIL request `min` is a floor rather than an exact count. Backward
// paging still honours it exactly: that is a caller walking the conversation a
// page at a time, and its page size is its own business.
const INDEX_TAIL_MIN_TURNS = 40;

function windowIndex(parsed, req) {
  const total = parsed.messages.length;
  const min = clampN(Math.trunc(req.min) || INDEX_WINDOW_TURNS, 1, 500);
  const cursor = clampN(Math.trunc(req.cursor) || 0, 0, total);
  let from; let to;
  const reset = req.version === 2 && req.cursor > total;
  if (req.at === 'after' && !reset) {
    from = req.version === 2 ? Math.max(0, cursor - INDEX_WINDOW_TURNS) : cursor;
    to = req.version === 2 ? Math.min(total, cursor + min) : total;
  } else if (req.at === 'before' && !reset) { to = cursor; from = Math.max(0, to - min); }
  else { to = total; from = Math.max(0, total - Math.max(min, INDEX_TAIL_MIN_TURNS)); }
  return {
    ...headOf(parsed),
    total,
    userTurns: null,
    turns: parsed.messages.slice(from, to).map((turn, i) => req.version === 2 ? { ...turn, id: `index:${from + i}` } : turn),
    window: { mode: 'index', start: from, end: to, atStart: from <= 0, atEnd: to >= total,
      ...(reset ? { reset: true } : req.version === 2 && req.at === 'after' ? { replaceFrom: from } : {}) },
  };
}

// The subagent marker lives in `session_meta`, the FIRST line of a codex
// rollout — a tail window never sees it, so a guardian thread would render as if
// it were the operator's conversation. Check the head before serving a window.
//
// That line is NOT small: it carries `base_instructions.text`, and every real
// rollout on this Space starts with 18–44 KB of it. Reading a fixed 16 KB and
// parsing what came back therefore never parsed at all, and the `catch` turned
// "I could not tell" into "not a subagent" — the guard silently never fired.
// So: grow the read until the line is whole, and if it still cannot be read,
// say so rather than assume the safe answer.
const FIRST_LINE_MAX = 4 * 1024 * 1024;

async function firstLine(file) {
  for (let span = 64 * 1024; ; span *= 4) {
    const buf = await rangeBuf(file, 0, span);
    const nl = buf.indexOf(0x0a);
    if (nl >= 0) return buf.toString('utf8', 0, nl);
    // Shorter than the span means we read the whole file: it is one line.
    if (buf.length < span) return buf.toString('utf8');
    if (span >= FIRST_LINE_MAX) return null;
  }
}

async function refuseCodexSubagent(file) {
  const line = await firstLine(file);
  let j = null;
  try { j = line == null ? null : JSON.parse(line); } catch { j = null; }
  if (!j) {
    // Unreadable head: fall back to the reader that walks the whole rollout,
    // which throws on the marker itself. Rare, and correctness beats the window.
    const e = new Error('could not read the head of this rollout');
    e.code = 'window-unavailable';
    throw e;
  }
  const p = j.payload || {};
  if (j.type === 'session_meta' && (p.thread_source === 'subagent' || p.source?.subagent)) {
    const err = new Error('this rollout is an internal guardian/subagent thread, not the session');
    err.code = 'trace-not-user-conversation';
    throw err;
  }
}

/**
 * One request against one located trace. `opts` picks the mode:
 *   { window: { at, cursor, bytes, min } } — a byte window (the reader's path)
 *   { summary: true }                      — whole-trace facts, no turns
 *   { offset, limit }                      — index paging (Overview, RENDER mode)
 * `decorate` is the bundle manifest pass, applied to every fresh parse.
 */
async function serveTrace({ key, harness, file, sessionId, size, stat, decorate, allowSubagent }, opts) {
  const identity = await traceRevision(file, stat || await fsp.stat(file), !WINDOWABLE.has(harness));
  const finish = (response) => ({ ...response, generation: identity.generation, revision: identity.revision,
    ...(response.window ? { window: { ...response.window, generation: identity.generation, revision: identity.revision } } : {}) });
  const full = () => cachedTrace(`${key}:${identity.revision}`, size, async () => {
      const parsed = await tracked(PHASE.readTrace, () => parseTraceFile(harness, file, sessionId, null, allowSubagent));
      if (decorate) await decorate(parsed);
      return parsed;
  });

  if (opts.summary) return finish(summaryOf(await full()));
  if (!opts.window) return finish(pageOf(await full(), opts.offset ?? 0, opts.limit ?? 200));
  const requested = opts.window;
  const reset = requested.version === 2 && ((requested.generation && requested.generation !== identity.generation)
    || (WINDOWABLE.has(harness) && requested.cursor > size));
  const request = reset ? { ...requested, at: 'tail' } : requested;
  if (!WINDOWABLE.has(harness)) {
    const result = windowIndex(await full(), request);
    if (reset) result.window.reset = true;
    return finish(result);
  }

  if (harness === 'codex' && !allowSubagent) {
    try {
      await refuseCodexSubagent(file);
    } catch (e) {
      if (e.code !== 'window-unavailable') throw e;
      return finish(windowIndex(await full(), request)); // whole-file read, which checks it properly
    }
  }
  const { parsed, cur } = await tracked(PHASE.readTrace, () =>
    readWindow(harness, file, sessionId, size, request, allowSubagent));
  if (decorate) await decorate(parsed);
  if (reset) cur.reset = true;
  return finish(windowOf(parsed, cur));
}

/**
 * Read one session's trace, paginated. `session` is an Agent Manager session
 * record; locating the file is delegated to findTrace() in share.js, which
 * already handles all five harnesses, per-session pins, cwd attribution,
 * ambiguity refusal and codex subagent rollouts. Do not reimplement it.
 */
export async function readTrace(session, opts = {}) {
  const hit = await findTrace(session, store.list());
  if (!hit) { const e = new Error('no trace found for this session'); e.code = 'no-trace'; throw e; }

  const st = await statRetry(hit.src);
  if (!st) { const e = new Error(`trace file unreadable: ${hit.src}`); e.code = 'no-trace'; throw e; }

  return serveTrace({
    key: `s:${session.id}:${hit.src}:${hit.sessionId || ''}:${st.mtimeMs}:${st.size}`,
    stat: st,
    harness: session.cli,
    file: hit.src,
    sessionId: hit.sessionId || session.sessionUuid || null,
    size: st.size,
  }, opts);
}

/**
 * Codex keeps a sub-agent's transcript as an ordinary rollout, in the same tree
 * as every other session, and says whose child it is in its own header:
 *
 *   "thread_source": "subagent",
 *   "source": { "subagent": { "thread_spawn": {
 *       "parent_thread_id": "01a0581a-5757-…", "depth": 1,
 *       "agent_path": "/root/pty_summary", "agent_nickname": "Curie" } } }
 *
 * So the roster is: every rollout whose header names this session as its parent.
 * That means reading first lines rather than a directory listing, which is why
 * the header is memoized per file+mtime — a rollout's header never changes once
 * written, and there are tens of files, not thousands.
 *
 * `agent_path` is the join key back to the parent's own records: the parent's
 * `spawn_agent` call carries `{"task_name":"pty_summary"}` and its output
 * `{"task_name":"/root/pty_summary"}`, and the completion post names the same
 * path as `Sender:`. There is no shared id anywhere in the pair, so the name is
 * the link — and it is exact, not a heuristic.
 */
const codexHeadMemo = new Map();   // file -> { key, head }

async function codexSubagentHeader(file) {
  const st = await statRetry(file);
  if (!st) return null;
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = codexHeadMemo.get(file);
  if (hit && hit.key === key) return hit.head;
  let head = null;
  try {
    for await (const j of jsonLines(file)) {
      const p = j.payload || j;
      if (j.type !== 'session_meta' && p?.type !== 'session_meta' && !p?.id) break;
      const spawn = p?.source?.subagent?.thread_spawn;
      head = {
        threadId: p?.id || null,
        parentThreadId: spawn?.parent_thread_id || null,
        depth: Number.isFinite(spawn?.depth) ? spawn.depth : null,
        agentPath: spawn?.agent_path || null,
        nickname: spawn?.agent_nickname || null,
        firstTs: j.timestamp ? Date.parse(j.timestamp) || null : null,
        bytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      };
      break;                       // the first line is the header
    }
  } catch { /* unreadable file: not a sub-agent as far as we know */ }
  if (codexHeadMemo.size > 400) codexHeadMemo.clear();
  codexHeadMemo.set(file, { key, head });
  return head;
}

async function codexSubagentRoster(session) {
  const parentId = session.codexSessionId
    || (session.codexRollout && (path.basename(session.codexRollout).match(UUID_RE) || [])[1])
    || null;
  if (!parentId) return { supported: true, reason: 'no rollout for this pane yet', dir: null, agents: [] };
  const agents = [];
  for (const file of await codexFiles()) {
    const head = await codexSubagentHeader(file);
    if (!head || head.parentThreadId !== parentId) continue;
    const task = head.agentPath || '';
    agents.push({
      agentId: head.threadId,
      agentType: head.nickname || 'sub-agent',
      description: task.split('/').filter(Boolean).pop() || head.nickname || 'sub-agent',
      /** codex has no per-call id; the task path is what the parent's records name */
      toolUseId: null,
      taskName: task || null,
      parentAgentId: head.parentThreadId,
      depth: head.depth,
      spawnedAt: head.firstTs,
      lastWroteAt: head.mtimeMs,
      bytes: head.bytes,
      hasTranscript: true,
    });
  }
  agents.sort((a, b) => (a.spawnedAt || 0) - (b.spawnedAt || 0));
  return { supported: true, dir: null, agents };
}

/**
 * The sub-agents a Claude session spawned, from the directory beside its own
 * transcript. (PoC — see docs/… nothing; this is the reader's sub-agent strip.)
 *
 *   <project>/<session-uuid>.jsonl          the parent, up to 292 MB here
 *   <project>/<session-uuid>/subagents/
 *       agent-<agentId>.jsonl               the child's transcript
 *       agent-<agentId>.meta.json           187 bytes, and the whole point
 *
 * The roster is a directory listing plus a few kilobytes: the sidecar names the
 * task (`description`), the exact spawning call (`toolUseId`), the parent agent
 * and the depth. Nothing here opens the parent transcript, which is the only
 * reason this can be asked for on a poll — reading the parent per poll is not
 * survivable at 292 MB.
 *
 * Two timestamps come free from stat(), and they are not the same thing:
 *   spawnedAt   — the sidecar's mtime. Written once, when the agent is created.
 *   lastWroteAt — the transcript's mtime. Moves while it works, and then stops
 *                 whether it finished or died. It is reported, never judged:
 *                 measured gaps between consecutive records inside a LIVE
 *                 sub-agent run to 601s (p99 112s), so "silent means dead" is
 *                 wrong several times an hour. Whether one is finished is
 *                 decided in the client from the parent's own records.
 */
export async function subagentRoster(session) {
  if (session.cli === 'codex') return codexSubagentRoster(session);
  const loc = await traceLocation(session);
  if (!loc || session.cli !== 'claude' || loc.format !== 'jsonl') {
    return { supported: false, reason: session.cli === 'claude' ? 'no transcript yet' : `${session.cli} keeps sub-agents elsewhere`, dir: null, agents: [] };
  }
  const dir = path.join(loc.path.replace(/\.jsonl$/, ''), 'subagents');
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return { supported: true, dir, agents: [] }; }

  const agents = [];
  for (const name of names) {
    const m = /^agent-([A-Za-z0-9_-]+)\.meta\.json$/.exec(name);
    if (!m) continue;
    const agentId = m[1];
    const metaPath = path.join(dir, name);
    const filePath = path.join(dir, `agent-${agentId}.jsonl`);
    let meta = {};
    try { meta = JSON.parse(await fsp.readFile(metaPath, 'utf8')) || {}; } catch { /* a half-written sidecar is still an agent */ }
    const [metaSt, fileSt] = await Promise.all([statRetry(metaPath), statRetry(filePath)]);
    agents.push({
      agentId,
      agentType: meta.agentType || null,
      description: meta.description || null,
      toolUseId: meta.toolUseId || null,
      parentAgentId: meta.parentAgentId || null,
      depth: Number.isFinite(meta.spawnDepth) ? meta.spawnDepth : null,
      spawnedAt: metaSt ? Math.round(metaSt.mtimeMs) : null,
      lastWroteAt: fileSt ? Math.round(fileSt.mtimeMs) : null,
      bytes: fileSt ? fileSt.size : 0,
      hasTranscript: !!fileSt,
    });
  }
  agents.sort((a, b) => (a.spawnedAt || 0) - (b.spawnedAt || 0));
  return { supported: true, dir, agents };
}

/**
 * One sub-agent's transcript, read as an ordinary trace.
 *
 * It IS an ordinary trace — same records, same normalizer, so the reader can
 * render a sub-agent with the component it already uses for a session. The file
 * is small (11 MB across all 38 of the largest session here) where the parent
 * is not, which is the other half of why this feature is affordable.
 *
 * `agentId` arrives from the browser and lands in a path, so it is matched
 * against the id shape rather than trusted.
 */
export async function readSubagentTrace(session, agentId, opts = {}) {
  return readTraceByPath(await subagentFile(session, agentId), opts, true);
}

async function subagentFile(session, agentId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(agentId || ''))) {
    const e = new Error('not a sub-agent id'); e.code = 'no-trace'; throw e;
  }
  if (session.cli === 'codex') {
    // The id IS a thread id, and a rollout's name carries it. Matched against
    // the roster rather than pasted into a path, so a browser cannot ask for a
    // file this session is not the parent of.
    const { agents } = await codexSubagentRoster(session);
    const mine = agents.find((a) => a.agentId === agentId);
    if (!mine) { const e = new Error('not a sub-agent of this pane'); e.code = 'no-trace'; throw e; }
    for (const file of await codexFiles()) {
      if (path.basename(file).includes(agentId)) return file;
    }
    const e = new Error('sub-agent rollout not found'); e.code = 'no-trace'; throw e;
  }
  const loc = await traceLocation(session);
  if (!loc || session.cli !== 'claude' || loc.format !== 'jsonl') {
    const e = new Error('this session keeps no sub-agent transcripts'); e.code = 'unsupported-harness'; throw e;
  }
  return path.join(loc.path.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId}.jsonl`);
}

/**
 * Is this file a trace we can render? Cheap: reads at most the first few lines.
 * Returns the harness id, or null for "just a .jsonl".
 */
export async function traceHarnessOf(file) {
  try { return await sniffHarness(file); } catch { return null; }
}

/**
 * Read ANY transcript on disk as a trace, by path — what the Files pane needs
 * when you open a rollout or a Claude transcript directly. The session-bound
 * reader above locates a file for a session; this one is handed the file and
 * sniffs the format the same way an imported bundle does.
 */
export async function readTraceByPath(file, opts = {}, allowSubagent = false) {
  const st = await statRetry(file);
  if (!st) { const e = new Error('trace file unreadable'); e.code = 'no-trace'; throw e; }

  const harness = await sniffHarness(file);
  if (!harness) { const e = new Error('unrecognized trace format'); e.code = 'unsupported-harness'; throw e; }

  return serveTrace({
    key: `f:${file}:${st.mtimeMs}:${st.size}${allowSubagent ? ':sub' : ''}`,
    stat: st,
    harness,
    file,
    sessionId: null,
    size: st.size,
    allowSubagent,
  }, opts);
}

/**
 * Read an accepted incoming bundle: DATA_DIR/traces/<envelopeId>/<name>.jsonl
 * plus meta/. The harness is sniffed from the file, since a bundle carries
 * whatever format the sender's harness ships.
 */
async function bundleFile(dir) {
  const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.jsonl'));
  if (!names.length) { const e = new Error('bundle has no trace file'); e.code = 'no-trace'; throw e; }
  return path.join(dir, names[0]);
}

export async function readTraceBundle(dir, opts = {}) {
  const file = await bundleFile(dir);
  const st = await statRetry(file);
  if (!st) { const e = new Error('bundle trace unreadable'); e.code = 'no-trace'; throw e; }

  const harness = await sniffHarness(file);
  if (!harness) { const e = new Error('unrecognized trace format'); e.code = 'unsupported-harness'; throw e; }

  // Applied to every parse of this bundle — a window is as entitled to the
  // sender's own description of it as a full read is.
  const decorate = async (parsed) => {
    let manifest = null;
    try { manifest = JSON.parse(await fsp.readFile(path.join(dir, 'meta', 'manifest.json'), 'utf8')); } catch {}
    // The manifest is the sender's own description of the bundle
    // (scripts/share-session.mjs writes it) and knows things the trace lines
    // don't: which harness produced it, what the sender called the session, the
    // working directory, and the session totals. Field names follow that
    // manifest, not this reader's shape — `harness` is an object there.
    if (manifest) {
      parsed.harnessLabel = label(manifest.harness) || parsed.harnessLabel;
      parsed.title = (manifest.session && manifest.session.name) || parsed.title;
      parsed.sessionId = parsed.sessionId || (manifest.session && manifest.session.uuid) || null;
      const s = manifest.stats || {};
      parsed.cwd = parsed.cwd || s.cwd || null;
      if (!parsed.usage && (s.tokensIn || s.tokensOut || s.cacheRead)) {
        parsed.usage = { in: s.tokensIn || 0, out: s.tokensOut || 0, cacheRead: s.cacheRead || 0 };
      }
      parsed.sharedBy = (manifest.origin && manifest.origin.user) || null;
    }
    // Provenance, written by importBundle: a received trace that can't say whose
    // it is has lost what makes it trustworthy.
    try {
      const src = JSON.parse(await fsp.readFile(path.join(dir, 'meta', 'source.json'), 'utf8'));
      parsed.source = { repo: src.repo || null, url: src.url || null, importedAt: src.importedAt || null };
    } catch { /* hand-placed bundle, or an older import */ }
  };

  return serveTrace({
    key: `b:${file}:${st.mtimeMs}:${st.size}`,
    stat: st,
    harness,
    file,
    sessionId: null,
    size: st.size,
    decorate,
  }, opts);
}

/* ------------------------------------------------------------------ images --
 *
 * One embedded image, by the ref a conversation response gave for it (see
 * trace-images.js). Each entry point resolves the transcript exactly as its
 * reading counterpart above does, so a ref can only ever be looked up in the
 * file that this session, sub-agent, workspace file or bundle reads — never in
 * a path the client chose — and is served only if that file holds that image.
 */
/**
 * `response` with each image block given `src`: the image route of the caller
 * that returned it (`base` + ref + `suffix`), since only the route knows its own
 * path. Copies the turns it touches; the parsed trace behind it is cached and
 * shared, so it is never written to.
 */
export function withImageUrls(response, base, suffix = '') {
  if (!response || !Array.isArray(response.turns)) return response;
  const turns = response.turns.map((t) => (!t.blocks?.some((b) => b.type === 'image' && b.ref) ? t : {
    ...t,
    blocks: t.blocks.map((b) => (b.type === 'image' && b.ref ? { ...b, src: `${base}${encodeURIComponent(b.ref)}${suffix}` } : b)),
  }));
  return { ...response, turns };
}

// An Antigravity conversation is a SQLite db, not lines: its ref's locator is
// the step index. Indexing and serving each read just that step (a primary-key
// lookup), so a conversation too large for the reader's step cache is never
// read whole for one image.
function agyImageRef(dbPath, ref) {
  let version = '';
  try { const st = fs.statSync(dbPath); version = `${st.dev}:${st.ino}`; } catch { /* imageIn checked it exists */ }
  return readImageRefWith(`agy:${dbPath}`, ref, (idx) => {
    let step = null;
    try { step = readAgyStep(dbPath, idx); } catch { return null; }
    return step && step.images?.length
      ? step.images.map((im) => ({ b64: im.data.toString('base64'), mediaType: im.mediaType }))
      : null;
  }, version);
}

async function imageIn(file, ref, harness = null) {
  const st = await statRetry(file);
  if (!st) { const e = new Error('trace file unreadable'); e.code = 'no-trace'; throw e; }
  if (harness === 'antigravity') return agyImageRef(file, ref);
  return readImageRef(file, ref);
}

export async function traceImage(session, ref) {
  const hit = await findTrace(session, store.list());
  if (!hit) { const e = new Error('no trace found for this session'); e.code = 'no-trace'; throw e; }
  return imageIn(hit.src, ref, session.cli);
}

export async function subagentTraceImage(session, agentId, ref) {
  return imageIn(await subagentFile(session, agentId), ref);
}

export async function traceImageByPath(file, ref) {
  const harness = await traceHarnessOf(file);
  if (!harness) { const e = new Error('unrecognized trace format'); e.code = 'unsupported-harness'; throw e; }
  return imageIn(file, ref, harness);
}

export async function traceImageBundle(dir, ref) {
  return imageIn(await bundleFile(dir), ref);
}

/* ------------------------------------------------------------------ search --
 *
 * Searching the WHOLE conversation, as opposed to the stretch the reader has
 * loaded. The reader keeps its instant filter over loaded exchanges; this is
 * the explicit action for everything older, and it is explicit precisely
 * because it reads the transcript.
 *
 * Scanning runs backward from the tail, newest first, because that is the order
 * a reader looks for something in. Each request is bounded in pages, bytes and
 * wall clock, and hands back a cursor to continue from — a long transcript is
 * several bounded requests rather than one unbounded one.
 *
 * The scan boundary for a live conversation is the size (or message count) read
 * at the start of the request. Output appended while it runs is outside this
 * request's stated scope rather than something it chases forever, and the
 * response says so.
 */
const SEARCH_MAX_QUERY = 200;
const SEARCH_MAX_HITS = 50;
const SEARCH_PAGE_BYTES = 256 * 1024;
/** Messages of context an indexed hit opens with, the hit itself last. */
const SEARCH_INDEX_CONTEXT = 40;
const SEARCH_MAX_BYTES = 12 * 1024 * 1024;   // scanned per request
const SEARCH_MAX_MS = 4_000;                 // per request
const SEARCH_MAX_PAGES = 40;                 // per request
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 120;

/**
 * The text of one turn as the reader would show it, and whether any of it was
 * clipped on the way here.
 *
 * Deliberately the same fields the reader's own loaded-history search uses
 * (`web/src/components/conversation/readerSearch.ts`), so the two scopes cannot
 * disagree about what counts as conversation: prompts, assistant text, thinking,
 * tool names, tool input and output, shell commands and their streams. Image
 * data and transport metadata are not conversation text.
 *
 * `clipped` matters because the parsers cap long blocks: a match in the part
 * that was cut is a match this scan cannot see, so a scan that passed over a
 * clipped block must not claim to have searched all of it.
 */
function searchableTurn(turn) {
  const parts = [];
  let clipped = false;
  if (turn.event && typeof turn.event.text === 'string') parts.push(turn.event.text);
  for (const block of turn.blocks || []) {
    if (block.type === 'image') continue;
    if (typeof block.name === 'string') parts.push(block.name);
    for (const key of ['text', 'command', 'stdout', 'stderr']) {
      if (typeof block[key] === 'string') parts.push(block[key]);
    }
    if (block.more) clipped = true;
  }
  return { text: parts.join('\n'), clipped };
}

/** A short, whitespace-collapsed excerpt around the first match, with the
 * match's position in it — the client highlights, the server does not emit
 * markup. */
function snippetOf(text, at, length) {
  const from = Math.max(0, at - SNIPPET_BEFORE);
  const to = Math.min(text.length, at + length + SNIPPET_AFTER);
  const head = (from ? '…' : '') + text.slice(from, at).replace(/\s+/g, ' ');
  const match = text.slice(at, at + length).replace(/\s+/g, ' ');
  const tail = text.slice(at + length, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : '');
  return { text: head + match + tail, at: head.length, length: match.length };
}

function hitsIn(turns, needle, locator) {
  const out = [];
  let clipped = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const { text, clipped: cut } = searchableTurn(turn);
    if (cut) clipped = true;
    if (!text) continue;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const occurrences = text.toLowerCase().split(needle).length - 1;
    out.push({
      id: turn.id || null,
      role: turn.role,
      ts: turn.ts || null,
      occurrences,
      clipped: cut,
      snippet: snippetOf(text, at, needle.length),
      ...locator(i, turn),
    });
  }
  return { hits: out, clipped };
}

/**
 * One bounded search request against one located trace.
 *
 * Returns hits newest-first with a `window` locator each: the cursor the reader
 * asks the ordinary window endpoint for to see that message with its
 * surrounding conversation. Nothing here mutates or advances the reader's live
 * cursor — a search is a read of the source, not a move through it.
 */
async function serveSearch({ key, harness, file, sessionId, size, stat, allowSubagent }, opts) {
  const q = typeof opts.q === 'string' ? opts.q.trim() : '';
  if (!q) { const e = new Error('empty search'); e.code = 'bad-query'; throw e; }
  if (q.length > SEARCH_MAX_QUERY) { const e = new Error('search text is too long'); e.code = 'bad-query'; throw e; }
  const limit = clampN(Math.trunc(opts.limit) || SEARCH_MAX_HITS, 1, SEARCH_MAX_HITS);
  const needle = q.toLowerCase();
  const identity = await traceRevision(file, stat || await fsp.stat(file), !WINDOWABLE.has(harness));
  // A cursor belongs to the source it was issued for. A replaced transcript
  // restarts the scan rather than continuing into unrelated bytes.
  const stale = opts.generation && opts.generation !== identity.generation;
  const base = { generation: identity.generation, revision: identity.revision, query: q };
  const started = Date.now();

  if (!WINDOWABLE.has(harness)) {
    // An indexed source is parsed whole either way, so one request covers the
    // whole conversation; only the RESULTS are paged, on exact message indices.
    const parsed = await cachedTrace(`${key}:${identity.revision}`, size, async () =>
      tracked(PHASE.readTrace, () => parseTraceFile(harness, file, sessionId, null, allowSubagent)));
    const total = parsed.messages.length;
    const from = stale ? total : clampN(Math.trunc(opts.cursor ?? total), 0, total);
    const { hits, clipped } = hitsIn(parsed.messages.slice(0, from), needle,
      (i) => ({ window: { at: 'before', cursor: i + 1, min: SEARCH_INDEX_CONTEXT } }));
    const page = hits.slice(0, limit);
    const more = hits.length > limit;
    return { ...base, mode: 'index', reset: !!stale, hits: page,
      next: more ? String(page[page.length - 1].window.cursor - 1) : null,
      complete: !more, clipped, scanned: from, boundary: total };
  }

  let at = stale ? size : clampN(Math.trunc(opts.cursor ?? size), 0, size);
  const hits = [];
  let clipped = false;
  let pages = 0;
  let bytes = 0;
  let atStart = at <= 0;
  let blocked = false;
  // Whole pages only. A cursor points at a page boundary, so continuing from it
  // can neither repeat a hit already returned nor step over one: `hits` may
  // overrun `limit` by the tail of the last page rather than be cut mid-page.
  while (!atStart && hits.length < limit && pages < SEARCH_MAX_PAGES
    && bytes < SEARCH_MAX_BYTES && Date.now() - started < SEARCH_MAX_MS) {
    const page = await tracked(PHASE.readTrace, () => readWindow(harness, file, sessionId, size,
      { at: 'before', cursor: at, bytes: SEARCH_PAGE_BYTES, min: 1, version: 2 }, allowSubagent));
    pages++;
    const end = page.cur.end ?? at;
    // The locator names the WHOLE window, size included, not just its end: the
    // same request reproduces exactly the page the hit was found in. An end
    // offset alone would be read back with some other span, and a hit near the
    // page's leading edge would then sit outside the window it pointed at.
    const found = hitsIn(page.parsed.messages, needle,
      () => ({ window: { at: 'before', cursor: end, bytes: SEARCH_PAGE_BYTES } }));
    if (found.clipped) clipped = true;
    hits.push(...found.hits);
    bytes += Math.max(0, at - page.cur.start);
    if (page.cur.blocked || page.cur.start >= at) { blocked = true; break; }
    at = page.cur.start;
    atStart = !!page.cur.atStart || at <= 0;
  }
  return {
    ...base, mode: 'bytes', reset: !!stale, hits,
    // Where a continuation resumes. `null` means this scan reached the start of
    // the conversation, or stopped on a record it cannot get past.
    next: atStart || blocked ? null : String(at),
    complete: atStart, blocked, clipped, scanned: bytes, boundary: size,
  };
}

/** Search a trace by path — the search-side counterpart of readTraceByPath(),
 * used by tests and by any caller that already located the file. */
export async function searchTraceByPath(file, opts = {}, allowSubagent = false) {
  const st = await statRetry(file);
  if (!st) { const e = new Error('trace file unreadable'); e.code = 'no-trace'; throw e; }
  const harness = await sniffHarness(file);
  if (!harness) { const e = new Error('unrecognized trace format'); e.code = 'unsupported-harness'; throw e; }
  return serveSearch({ key: `f:${file}:${st.mtimeMs}:${st.size}${allowSubagent ? ':sub' : ''}`,
    stat: st, harness, file, sessionId: null, size: st.size, allowSubagent }, opts);
}

/** Search one session's transcript. `session` is an Agent Manager session
 * record; locating the file is delegated to findTrace() exactly as reads are. */
export async function searchTrace(session, opts = {}) {
  const hit = await findTrace(session, store.list());
  if (!hit) { const e = new Error('no trace found for this session'); e.code = 'no-trace'; throw e; }
  const st = await statRetry(hit.src);
  if (!st) { const e = new Error(`trace file unreadable: ${hit.src}`); e.code = 'no-trace'; throw e; }
  return serveSearch({
    key: `s:${session.id}:${hit.src}:${hit.sessionId || ''}:${st.mtimeMs}:${st.size}`,
    stat: st,
    harness: session.cli,
    file: hit.src,
    sessionId: hit.sessionId || session.sessionUuid || null,
    size: st.size,
  }, opts);
}
