import type { TraceBlock, TraceCursor, TraceReq, TraceSummary, TraceTurn, TraceWindow } from '../api';
import { countExchanges, holdsPrompt, reconcileTrace } from './readerModel';

// Persisted order is authoritative. Replace a native turn at its existing
// position, never move it to the tail merely because it still has live data.
export function mergeLiveTrace(raw: TraceTurn[], live?: TraceWindow['live']): TraceTurn[] {
  if (!live?.turns.length) return raw;
  // Byte windows may begin after Codex's turn_context. Carry native identity
  // across contiguous persisted fragments, bounded by explicit task markers.
  // Never join by answer text: equal answers can belong to different turns.
  let nativeId: string | undefined;
  raw = raw.map(t => {
    if (t.event?.type === 'task-start') nativeId = undefined;
    if (t.nativeTurnId) nativeId = t.nativeTurnId;
    const record = !t.nativeTurnId && nativeId ? { ...t, nativeTurnId: nativeId } : t;
    if (t.event?.type === 'task-complete') nativeId = undefined;
    return record;
  });
  // A cold window can start mid-turn. Its explicit completion identifies only
  // that preceding fragment, never records on the other side of a boundary.
  nativeId = undefined;
  for (let i = raw.length - 1; i >= 0; i--) {
    const t = raw[i];
    if (t.event?.type === 'task-complete') nativeId = t.nativeTurnId;
    if (t.nativeTurnId) nativeId = t.nativeTurnId;
    else if (nativeId) raw[i] = { ...t, nativeTurnId: nativeId };
    if (t.event?.type === 'task-start') nativeId = undefined;
  }
  const complete = new Set(raw.filter(t => t.event?.type === 'task-complete').map(t => t.nativeTurnId));
  const replacements = new Set(live.replaceTurnIds);
  const groups = new Map<string, TraceTurn[]>();
  for (const t of live.turns) {
    if (!t.nativeTurnId || !replacements.has(t.nativeTurnId) || complete.has(t.nativeTurnId)) continue;
    const group = groups.get(t.nativeTurnId) || [];
    group.push(t); groups.set(t.nativeTurnId, group);
  }
  const anchors = new Set(raw.map(t => t.nativeTurnId));
  const emitted = new Set<string>();
  const records: TraceTurn[] = [];
  const emit = (id: string) => {
    if (!emitted.has(id)) { records.push(...(groups.get(id) || [])); emitted.add(id); }
  };
  for (const t of raw) {
    const id = t.nativeTurnId;
    if (!id || !groups.has(id)) { records.push(t); continue; }
    // A not-yet-persisted group preceding this anchor stays before it.
    for (const pending of groups.keys()) {
      if (pending === id) break;
      if (!anchors.has(pending)) emit(pending);
    }
    emit(id);
  }
  for (const id of groups.keys()) emit(id);
  return records;
}

export const INITIAL_WINDOW_BYTES = 128 * 1024;
export const INITIAL_WINDOW_TURNS = 2;
export const WINDOW_BYTES = 384 * 1024;
export const REQUEST_TIMEOUT_MS = 12_000;
export const SUMMARY_DELAY_MS = 400;
export const SUMMARY_REFRESH_MS = 5 * 60_000;

/* ---- automatic recent-history fill (docs/reader-architecture.md §Initial history) ----
 *
 * The first window is deliberately small so the first paint is cheap. That is
 * also why a cold reader used to show one or two exchanges: 128 KiB is one
 * exchange of a tool-heavy trace, and an indexed source took `min` literally.
 * So after the first window lands, the store keeps paging backward on its own
 * until it holds a useful amount of recent conversation.
 *
 * A count is a target, never a promise: a trace whose records are huge will hit
 * a budget first, and the reader still discloses the remaining history behind
 * `Load earlier turns`. Every bound below exists so that a pathological trace
 * costs a bounded amount of work rather than looping. */

/** Exchanges a cold reader tries to have available. A starting point, tuned
 * against the fixtures in `web/test/readerHistory.test.mjs`; the operator asked
 * for "a bit more extensive" history, not for an exact number. */
export const HISTORY_TARGET_EXCHANGES = 20;
/**
 * Exchanges a cold reader must deliver before it settles for a partial view.
 *
 * The target above is best effort inside one modest budget, and on a
 * tool-heavy conversation that budget runs out first: replayed against a real
 * session it stopped at nine exchanges after six backward pages, and once the
 * injected AGENTS.md envelope stopped counting as one, eight. The operator asks
 * for at least eight ACTUAL exchanges, so while the reader is still short of
 * the floor it may spend a larger allowance to get there.
 *
 * The spend is CUMULATIVE for the whole run and is never reset on reaching the
 * floor. So the larger allowance buys the floor, not a second budget after it:
 * a run that needed more than `FILL_MAX_REQUESTS` pages to reach eight has
 * already exceeded the modest cap, and the next step stops at `limited` with
 * the target unreached. That is deliberate. The floor is the promise; the
 * target is what a run reaches when the conversation is cheap enough to let it,
 * and on the tool-heavy traces the floor was written for it often will not.
 * Bounded and honest either way — `fill: 'limited'`, the Earlier control stays
 * usable, and nothing loops.
 */
export const HISTORY_MIN_EXCHANGES = 8;
/** A viewport of very short exchanges can ask for more than the target. Past
 * this the reader stops raising it, so tiny rows cannot page a whole trace. */
export const HISTORY_MAX_EXCHANGES = 60;
/** Backward pages one fill may spend. Six 384 KiB pages ≈ 2.3 MiB. */
export const FILL_MAX_REQUESTS = 6;
/** The same three bounds while still below the floor. Roughly 2.5× the reach,
 *  which covers the measured shortfall without turning a pathological trace
 *  into an unbounded read. */
export const FILL_FLOOR_MAX_REQUESTS = 16;
/**
 * Transcript one fill may ADD to what the reader retains, in bytes (indexed
 * rows charged at their estimated in-memory size, `turnSize`).
 *
 * Retained, not read: a page's size is not knowable before fetching it, so the
 * request that crosses this is the last one — the ceiling is this plus one
 * page. And a server page reads a little more than it returns, because it
 * discards the partial record at its leading edge. What bounds the READ is
 * `FILL_MIN_TURNS` below, which stops the server growing one response beyond a
 * single oversized record; the request count bounds how many such pages there
 * can be. On 900 KiB answers that is four pages reading 1.5 MiB each and
 * retaining 4.4 MiB, where an unbounded floor grew single pages to six.
 */
export const FILL_MAX_RETAINED_BYTES = 3 * 1024 * 1024;
export const FILL_FLOOR_MAX_RETAINED_BYTES = 8 * 1024 * 1024;
/** Wall clock one continuous run may span, including waits between steps. */
export const FILL_MAX_MS = 20_000;
export const FILL_FLOOR_MAX_MS = 45_000;
/** Between steps, so the paint, the live poll and user input all get a turn. */
export const FILL_STEP_MS = 50;
/**
 * Message floor a speculative backward page asks for.
 *
 * Not a page size: the server grows one response until it holds this many whole
 * records, so the floor is what bounds a single request on a trace of huge
 * records. Omitting it left the server's own default of twelve in charge, which
 * on 900 KiB answers grew one page to six megabytes — a budget the client then
 * charged for only after the next page had already been scheduled. One is the
 * tightest floor that still guarantees a page makes progress; on ordinary
 * traces the first 384 KiB span satisfies it immediately and nothing changes.
 */
export const FILL_MIN_TURNS = 1;
/**
 * The last prompt: a cold reader reaches back at least to the operator prompt
 * that opened the most recent turn, so it never opens on half a turn with
 * nothing above it to say what was asked.
 *
 * The exchange targets above cannot promise that. A trace counts the agent
 * output in front of its first loaded prompt as one exchange, and one long
 * tool-heavy turn is just that: one "exchange" that can be larger than the
 * floor's whole budget, so the fill used to stop inside it.
 *
 * So while the window holds no operator prompt (`holdsPrompt`) and the cursor
 * is not at the start, the fill runs on this larger allowance instead. Measured
 * on the 94 Claude traces over 200 KiB on the Space this was written on, the
 * stretch from the last prompt to the end of the file was 0.4 MiB at the
 * median, 3.5 MiB at p95 and 9.8 MiB at most; the floor's 8 MiB stopped short of
 * that last one. 32 MiB of retained transcript covers it three times over.
 *
 * Still a cap and never a loop: a turn longer than this, a record no window can
 * read past (`blocked`), a failing read or a cursor that stops advancing all
 * end the fill at `limited`, and the reader then says that the prompt of the
 * turn it shows is not loaded (ConversationView's top row). The spend is the
 * same cumulative spend as the floor's, so having bought the prompt it buys
 * nothing more: the next step is checked against the smaller caps.
 */
export const FILL_PROMPT_MAX_REQUESTS = 48;
export const FILL_PROMPT_MAX_RETAINED_BYTES = 32 * 1024 * 1024;
export const FILL_PROMPT_MAX_MS = 90_000;
/** A byte page while hunting for the prompt. Larger than WINDOW_BYTES so a
 * 32 MiB turn is ~32 requests rather than ~85; `FILL_MIN_TURNS` still stops
 * the server growing it past a single oversized record. Indexed sources keep
 * their ordinary 100-row page: at most 4,800 rows by the request cap, and
 * fewer when the rows are large, because they are charged by size. */
export const FILL_PROMPT_WINDOW_BYTES = 1024 * 1024;
/**
 * Estimated in-memory size of one record: UTF-16 text and image data plus a
 * fixed overhead per record and per block. The one estimate both the cache
 * pruning (`retainedSize`) and the fill's charge for an indexed page use.
 *
 * An indexed source has no byte offsets to charge, and a flat per-row price
 * undercharged it badly: rows of 20,000-character blocks were charged 4 KiB
 * each, so a fill "within 32 MiB" retained an estimated 186 MiB.
 */
const turnSize = (t: TraceTurn) => 128 + 2 * (t.event?.text.length || 0)
  + t.blocks.reduce((b, v) => b + 128 + 2 * blockChars(v), 0);
/** The characters a block retains. Exhaustive on purpose: a block type added
 * to TraceBlock without a case here fails the typecheck instead of being
 * charged nothing, which is how agy's shell output went uncounted. */
function blockChars(b: TraceBlock): number {
  switch (b.type) {
    case 'text': case 'thinking': case 'compaction': return b.text.length;
    case 'tool_use': return b.name.length + b.text.length;
    case 'tool_result': return b.text.length;
    case 'shell': return b.command.length + (b.stdout?.length || 0) + (b.stderr?.length || 0);
    case 'image': return b.src.length + (b.mediaType?.length || 0);
    default: { const unknown: never = b; return unknown; }
  }
}

const sameFields = (a: object, b: object) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
};

export interface TraceSource {
  window(req: TraceReq, bytes?: number, min?: number, signal?: AbortSignal): Promise<TraceWindow>;
  summary(signal?: AbortSignal): Promise<TraceSummary>;
}
export type Meta = Omit<TraceWindow, 'turns' | 'window'>;
export type TraceHeadInfo = Meta & { loaded: number; atStart: boolean; blocked: boolean };
export type ReaderChange = { type: 'prepend' | 'append' | 'reset'; count: number };
export interface ReaderSnapshot {
  turns: TraceTurn[];
  head: TraceHeadInfo | null;
  cursor: TraceCursor | null;
  phase: 'loading' | 'empty' | 'ready' | 'error';
  loading: 'tail' | 'before' | 'after' | null;
  error: string | null;
  errorCode: string | null;
  notice: string | null;
  lastSuccess: number;
  activityConfirmed: boolean;
  version: number;
  /** Automatic recent-history fill: 'filling' while it pages backward, 'done'
   * when the target is met and the latest prompt is loaded, 'limited' when a
   * budget or the source stopped it first (the reader keeps disclosing earlier
   * history either way). */
  fill: 'idle' | 'filling' | 'done' | 'limited';
}

export function mergeMeta(prev: Meta | null, next: Meta): Meta {
  if (!prev) return next;
  const out = { ...prev };
  for (const [key, value] of Object.entries(next)) {
    // Runtime state is authoritative, including unknown/null on disconnect.
    // Historical metadata still keeps its previous nonempty values.
    if (key === 'activity' && next.interaction) { out.activity = next.activity; continue; }
    if (value === null || value === undefined || value === '') continue;
    if (key === 'lastTs' && (value as number) < prev.lastTs) continue;
    if (key === 'firstTs' && (!value || (prev.firstTs && (value as number) > prev.firstTs))) continue;
    (out as Record<string, unknown>)[key] = value;
  }
  return sameFields(prev, out) ? prev : out;
}

/** Deadlines race the operation, not just AbortSignal: suspended/fixture fetches
 * may never reject when aborted. A canceled request must always release its slot. */
async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, abort: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let rejectAbort: () => void;
  const canceled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new Error('Read canceled'));
    abort.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error('The transcript read timed out. Retrying…')); abort.abort(); }, REQUEST_TIMEOUT_MS);
  });
  try { return await Promise.race([Promise.resolve().then(() => run(abort.signal)), canceled, deadline]); }
  finally { clearTimeout(timer); abort.signal.removeEventListener('abort', rejectAbort); }
}

export class ReaderStore {
  private state: ReaderSnapshot = { turns: [], head: null, cursor: null, phase: 'loading', loading: null,
    error: null, errorCode: null, notice: null, lastSuccess: 0, activityConfirmed: false, version: 0, fill: 'idle' };
  private raw: TraceTurn[] = [];
  private meta: Meta | null = null;
  private summary: TraceSummary | null = null;
  private listeners = new Set<() => void>();
  private observers = new Set<(change: ReaderChange) => void>();
  private consumers = 0;
  private sequence = 0;
  private request: { abort: AbortController; token: number; promise: Promise<number>; speculative: boolean } | null = null;
  private summaryRequest: AbortController | null = null;
  private poll: ReturnType<typeof setTimeout> | null = null;
  private summaryTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private summaryAt = 0;
  private summaryFailures = 0;
  /** 0 = this consumer does not want automatic history (child readers, previews). */
  private want = 0;
  private fillTimer: ReturnType<typeof setTimeout> | null = null;
  private spent = { requests: 0, bytes: 0, since: 0 };
  /** A speculative page in flight, and where the cursor was before it. */
  private step: { from: number; added: number; hunting: boolean } | null = null;
  private stalled = false;
  constructor(private source: TraceSource) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  observe = (listener: (change: ReaderChange) => void) => { this.observers.add(listener); return () => { this.observers.delete(listener); }; };
  setSource(source: TraceSource) { this.source = source; }
  get retainedSize() { return this.raw.reduce((n, t) => n + turnSize(t), 0); }
  get active() { return this.consumers > 0; }

  private publish(patch: Partial<ReaderSnapshot>, change?: ReaderChange) {
    if (change) for (const observer of this.observers) observer(change);
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private head(turns: TraceTurn[], cursor: TraceCursor): TraceHeadInfo {
    const summary = this.summary && (!this.meta?.revision || this.summary.revision === this.meta.revision) ? this.summary : null;
    const head = { ...summary, ...this.meta, total: summary?.total ?? this.meta?.total ?? null,
      userTurns: this.meta?.userTurns ?? summary?.userTurns ?? null,
      usage: this.meta?.usage || summary?.usage || null,
      firstTs: this.meta?.firstTs || summary?.firstTs || 0,
      // The matching full summary sees lifecycle markers outside a small tail.
      activity: this.meta?.interaction ? this.meta.activity : summary?.activity ?? this.meta?.activity ?? null,
      loaded: turns.length, atStart: cursor.atStart, blocked: !!cursor.blocked } as TraceHeadInfo;
    for (const key of ['note', 'title', 'harnessLabel', 'sessionId', 'model', 'cwd', 'source', 'sharedBy'] as const) {
      if (!head[key] && summary?.[key]) (head as Record<string, unknown>)[key] = summary[key];
    }
    head.truncated = !!(this.meta?.truncated || summary?.truncated);
    return this.state.head && sameFields(head, this.state.head) ? this.state.head : head;
  }

  retain() {
    this.consumers++;
    if (this.consumers === 1) {
      void this.read(this.state.cursor ? 'after' : 'tail'); this.scheduleSummary();
      // A warm store keeps its history and its spent budget: coming back to a
      // pane must not re-run the preload, but it may still finish one that a
      // budget or an unmount cut short.
      this.planFill();
    }
    return () => {
      this.consumers = Math.max(0, this.consumers - 1);
      if (!this.consumers) {
        this.cancel();
        this.stopFill();
        clearTimeout(this.poll); this.poll = null;
        clearTimeout(this.summaryTimer); this.summaryTimer = null;
        this.summaryRequest?.abort(); this.summaryRequest = null;
        if (this.state.activityConfirmed) this.publish({ activityConfirmed: false });
        // React may be transferring ownership to a new mounted subscriber in
        // this same effect pass. Evict only after those retains have run.
        queueMicrotask(pruneReaders);
      }
    };
  }
  private cancel() {
    this.sequence++;
    this.request?.abort.abort(); this.request = null;
    if (this.state.loading) this.publish({ loading: null });
  }
  /**
   * Read the first window ahead of anyone showing it, so the first switch to
   * the reader paints text instead of waiting on the network. One read and
   * nothing else: an unretained store schedules no poll, no summary and no
   * history fill (each checks `active`), and a store that already has a window
   * or a reader of its own is left alone.
   */
  prewarm = () => {
    if (this.active || this.request || this.state.cursor) return;
    void this.read('tail');
  };
  /** Explicit refresh/foreground recovery replaces a possibly frozen request. */
  refresh = () => {
    this.cancel(); this.resetFill(); this.failures = 0;
    this.summaryRequest?.abort(); this.summaryRequest = null;
    clearTimeout(this.summaryTimer); this.summaryTimer = null;
    this.summaryFailures = 0; this.summaryAt = 0; this.scheduleSummary();
    return this.read(this.state.cursor ? 'after' : 'tail');
  };
  loadOlder = () => {
    // A user paging backward must not inherit an unrelated poll's promise.
    // Canceling leaves the accepted forward cursor intact for the next poll.
    const cursor = this.state.cursor;
    if (cursor && !cursor.atStart && !cursor.blocked && this.state.loading === 'after') this.cancel();
    return this.read('before');
  };
  loadNewer = () => this.read(this.state.cursor ? 'after' : 'tail');
  dismissNotice = () => this.publish({ notice: null });

  /**
   * How many recent exchanges this reader wants available without being asked.
   * Consumers opt in: a child transcript opens at the top of its own context
   * and a collapsed preview should not page anything, so both leave it at 0.
   *
   * Raising it (the view does, when a page of very short exchanges has not
   * covered the scroller yet) resumes a fill that had reached the old target.
   * It never resets a budget that a real limit already exhausted.
   */
  wantHistory = (exchanges: number) => {
    const next = Math.min(Math.max(0, Math.trunc(exchanges)), HISTORY_MAX_EXCHANGES);
    if (next <= this.want) return;
    this.want = next;
    if (this.state.fill === 'done') this.publish({ fill: 'idle' });
    this.planFill();
  };

  private stopFill() {
    clearTimeout(this.fillTimer); this.fillTimer = null;
    // The wall clock measures one continuous run: it exists to stop a slow
    // source filling forever, not to forbid a fill on a pane reopened later.
    // Requests and bytes stay cumulative, so total work per transcript is still
    // capped however many times it is reopened.
    this.spent.since = 0;
    this.step = null;
    if (this.state.fill === 'filling') this.publish({ fill: 'idle' });
  }
  /** A fresh transcript (or an explicit refresh) is allowed a fresh budget. */
  private resetFill() {
    this.stopFill();
    this.spent = { requests: 0, bytes: 0, since: 0 };
    this.step = null;
    this.stalled = false;
    if (this.state.fill !== 'idle') this.publish({ fill: 'idle' });
  }
  /**
   * Decide whether to take another backward step, and why not if not. Called
   * after every accepted read, so a fill that a user page or a live append
   * interrupted simply continues from wherever the store now is.
   */
  /**
   * Charge the step that just finished, before anything decides on the next
   * one. Deliberately not in a `.then()` chained onto the read: `read()`'s
   * `finally` calls this, and a promise callback attached downstream of it runs
   * afterwards — so the budget was still reading zero when the following page
   * was scheduled, and one more request always went out over the limit.
   */
  private settleStep() {
    const step = this.step;
    if (!step) return;
    this.step = null;
    const cursor = this.state.cursor;
    if (!cursor) return;
    // Progress is the cursor moving: bytes for a byte source, rows for an
    // indexed one. A byte source is charged what it moved over; an indexed one
    // has no byte offsets, so it is charged the estimated size of the rows the
    // page added (`turnSize`). One budget both kinds of source can exhaust.
    const moved = Math.max(0, step.from - cursor.start);
    this.spent.bytes += cursor.mode === 'index' ? step.added : moved;
    // A page that moved nothing cannot be retried into progress: an oversized
    // record is in the way, or the source has nothing more to give.
    if (!moved) this.stalled = true;
  }
  private planFill() {
    this.settleStep();
    if (this.fillTimer || !this.want || !this.active) return;
    const { cursor, turns } = this.state;
    if (!cursor || this.state.loading) return;             // wait for the read in flight
    const have = countExchanges(turns);
    // The prompt of the latest turn is owed on top of the count: a window of
    // agent output with no prompt above it is not done, however it counts.
    const prompt = holdsPrompt(turns);
    if (have >= this.want && prompt) { if (this.state.fill !== 'done') this.publish({ fill: 'done' }); return; }
    // Nothing more to fetch, or nothing we can fetch: an honest partial view.
    if (cursor.atStart || cursor.blocked || this.state.error || this.stalled) return this.limited();
    if (!this.spent.since) this.spent.since = Date.now();
    // Below the floor the reader is still short of what the operator asked to
    // see, so it may spend more before giving up. `want` can be lower than the
    // floor (a small embedded reader asks for less); never spend more than it
    // actually wants.
    //
    // `this.spent` keeps accumulating across the crossing: reaching the floor
    // lowers the cap rather than granting a fresh budget, so a run that spent
    // more than the modest cap getting there stops at the floor. See
    // HISTORY_MIN_EXCHANGES.
    //
    // Without the latest prompt the reader is missing the start of what it is
    // showing, and the largest allowance applies (FILL_PROMPT_*).
    const floor = Math.min(this.want, HISTORY_MIN_EXCHANGES);
    const hunting = !prompt;
    const reaching = have < floor;
    const maxRequests = hunting ? FILL_PROMPT_MAX_REQUESTS : reaching ? FILL_FLOOR_MAX_REQUESTS : FILL_MAX_REQUESTS;
    const maxBytes = hunting ? FILL_PROMPT_MAX_RETAINED_BYTES : reaching ? FILL_FLOOR_MAX_RETAINED_BYTES : FILL_MAX_RETAINED_BYTES;
    const maxMs = hunting ? FILL_PROMPT_MAX_MS : reaching ? FILL_FLOOR_MAX_MS : FILL_MAX_MS;
    if (this.spent.requests >= maxRequests || this.spent.bytes >= maxBytes
      || Date.now() - this.spent.since >= maxMs) return this.limited();
    if (this.state.fill !== 'filling') this.publish({ fill: 'filling' });
    this.fillTimer = setTimeout(() => {
      this.fillTimer = null;
      const from = this.state.cursor;
      if (!this.want || !this.active || this.state.loading || !from) return this.planFill();
      this.step = { from: from.start, added: 0, hunting: !holdsPrompt(this.state.turns) };
      this.spent.requests++;
      void this.read('before', true);
    }, FILL_STEP_MS);
  }
  private limited() {
    if (this.state.fill !== 'limited') this.publish({ fill: 'limited' });
  }

  private schedule(delay?: number) {
    clearTimeout(this.poll);
    if (!this.active) return;
    const recent = Date.now() - (this.meta?.lastTs || 0) < 120_000;
    const cadence = this.meta?.interaction ? (this.meta.activity === 'working' || this.meta.interaction.requests.length ? 1000 : 3000) : this.state.cursor?.mode === 'index' ? 10_000 : recent ? 3_000 : 10_000;
    this.poll = setTimeout(() => { this.poll = null; void this.loadNewer(); }, delay ?? (this.failures ? Math.min(30_000, 1500 * 2 ** Math.min(this.failures, 5)) : cadence));
  }
  private read(direction: 'tail' | 'before' | 'after', speculative = false): Promise<number> {
    const cursor = this.state.cursor;
    if (direction === 'before' && (!cursor || cursor.atStart || cursor.blocked)) return Promise.resolve(0);
    if (this.request) {
      // Going forward is live output and explicit user intent; going backward
      // speculatively is neither. Handing a forward caller the fill's promise
      // means Latest, refresh and the poll all quietly wait for a backward page
      // and never ask for the newest messages at all. The abandoned step is
      // uncharged and un-stalled — it simply did not happen — and `planFill`
      // starts it again once this read settles.
      if (direction === 'before' || !this.request.speculative) return this.request.promise;
      this.step = null;
      this.cancel();
    }
    if (direction === 'after' && !cursor) direction = 'tail';
    const token = ++this.sequence;
    const abort = new AbortController();
    const req: TraceReq = direction === 'tail' ? { at: 'tail' } : { at: direction,
      cursor: direction === 'before' ? cursor.start : cursor.end, generation: cursor.generation };
    this.publish({ loading: direction });
    // A speculative page asks for the smallest floor that still makes progress,
    // so the server cannot grow one response past a single oversized record.
    // An indexed source reads `min` as an exact page size instead of a floor to
    // grow to, so it keeps the ordinary page.
    const floor = direction === 'tail' ? INITIAL_WINDOW_TURNS
      : speculative && cursor?.mode !== 'index' ? FILL_MIN_TURNS : undefined;
    const span = direction === 'tail' ? INITIAL_WINDOW_BYTES
      : speculative && this.step?.hunting && cursor?.mode !== 'index' ? FILL_PROMPT_WINDOW_BYTES : WINDOW_BYTES;
    const promise = bounded((signal) => this.source.window(req, span, floor, signal), abort)
      .then((response) => {
        if (token !== this.sequence) return 0;
        const { turns: got, window: win, ...metadata } = response;
        const reset = direction === 'tail' || !!win.reset || !!win.gap
          || !!(cursor?.generation && win.generation && cursor.generation !== win.generation);
        let nextCursor: TraceCursor;
        if (reset) { this.raw = got; this.meta = metadata; this.summary = null; nextCursor = win; }
        else if (direction === 'before') {
          if (speculative && this.step) this.step.added = got.reduce((n, t) => n + turnSize(t), 0);
          this.raw = [...got, ...this.raw]; this.meta = mergeMeta(this.meta, { ...metadata,
            live: this.meta?.live, interaction: this.meta?.interaction, activity: this.meta?.activity, model: this.meta?.model, revision: this.meta?.revision });
          nextCursor = { ...cursor, start: win.start, atStart: win.atStart, blocked: win.blocked };
        } else {
          if (win.mode === 'index' && win.replaceFrom !== undefined) {
            const keep = Math.max(0, win.replaceFrom - cursor.start);
            const skip = Math.max(0, cursor.start - win.replaceFrom);
            // Reuse unchanged DB messages; a revision can change while this
            // source's selected conversation has not.
            const incoming = got.slice(skip).map((turn, i) => {
              const old = this.raw[keep + i]; return old && JSON.stringify(old) === JSON.stringify(turn) ? old : turn;
            });
            this.raw = [...this.raw.slice(0, keep), ...incoming];
          } else if (got.length) this.raw = [...this.raw, ...got];
          this.meta = mergeMeta(this.meta, metadata);
          nextCursor = { ...cursor, end: win.end, atEnd: win.atEnd, generation: win.generation, revision: win.revision };
        }
        const live = this.meta?.live;
        const records = mergeLiveTrace(this.raw, live);
        const turns = reconcileTrace(records, reset ? [] : this.state.turns);
        const changed = turns !== this.state.turns;
        const count = turns.length - this.state.turns.length;
        const change: ReaderChange | undefined = reset ? { type: 'reset', count: turns.length }
          : changed ? { type: direction === 'before' ? 'prepend' : 'append', count: Math.max(0, count) } : undefined;
        this.failures = win.blocked ? 5 : 0;
        this.publish({ turns, cursor: nextCursor, head: this.head(turns, nextCursor), phase: turns.length ? 'ready' : 'empty',
          error: win.blocked && direction === 'after' ? 'A transcript record is too large to read. Download the raw trace to inspect it.' : null,
          errorCode: null, lastSuccess: Date.now(), version: this.state.version + (changed || reset ? 1 : 0),
          // Live runtime metadata describes NOW, independently of which
          // persisted history window this response has caught up to.
          activityConfirmed: direction !== 'before' ? !!metadata.interaction || !!win.atEnd : this.state.activityConfirmed,
          notice: reset && cursor ? 'The transcript changed or was replaced. Showing its current content.' : this.state.notice }, change);
        if (reset) this.resetFill();
        this.scheduleSummary();
        return Math.max(0, count);
      }).catch((error) => {
        if (token !== this.sequence) return 0;
        this.failures++;
        // Failure ends the fill; the text and composer that are already here
        // stay, and Earlier/Retry remain the way forward.
        this.stopFill();
        const code = typeof error?.code === 'string' ? error.code : null;
        this.publish({ error: code === 'no-trace' && !this.state.head ? null : error?.message || 'Could not read the transcript',
          errorCode: code, activityConfirmed: false, phase: this.state.head ? this.state.phase : code === 'no-trace' ? 'empty' : 'error' });
        return 0;
      }).finally(() => {
        if (token !== this.sequence) return;
        this.request = null; this.publish({ loading: null });
        const catchup = direction !== 'before' && this.state.cursor && !this.state.cursor.atEnd && !this.failures && !this.state.error;
        // A backward page says nothing about new output, so it must not restart
        // the forward poll's clock. Rescheduling here pushed the poll back on
        // every page, and a fill whose pages come faster than the cadence held
        // off live output for its whole run (up to FILL_PROMPT_MAX_MS). An
        // already-pending poll keeps its deadline; one is only started if none
        // is pending (the first read, or after a failure cleared it).
        if (direction !== 'before' || !this.poll) this.schedule(catchup ? 50 : undefined);
        // After the slot is free, so a fill step never races the read that
        // produced it. Every accepted read re-decides: a fill that a user page
        // or a live append interrupted just continues from where the store is.
        this.planFill();
      });
    this.request = { abort, token, promise, speculative };
    return promise;
  }

  private scheduleSummary() {
    if (!this.active || !this.meta || this.summaryRequest || this.summaryTimer) return;
    if (this.summary && (!this.meta.revision || this.summary.revision === this.meta.revision)) return;
    const wait = Math.max(SUMMARY_DELAY_MS, this.summaryAt + (this.summaryFailures ? Math.min(30_000, 2000 * 2 ** this.summaryFailures) : this.summary ? SUMMARY_REFRESH_MS : 0) - Date.now());
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = null;
      if (!this.active) return;
      const abort = new AbortController(); this.summaryRequest = abort; this.summaryAt = Date.now();
      const generation = this.state.cursor?.generation;
      void bounded((signal) => this.source.summary(signal), abort).then((summary) => {
        if (this.summaryRequest !== abort || generation !== this.state.cursor?.generation) return;
        this.summary = summary; this.summaryFailures = 0;
        if (this.state.cursor) this.publish({ head: this.head(this.state.turns, this.state.cursor) });
      }).catch(() => { if (this.summaryRequest === abort) this.summaryFailures = Math.min(4, this.summaryFailures + 1); })
        .finally(() => { if (this.summaryRequest === abort) { this.summaryRequest = null; this.scheduleSummary(); } });
    }, wait);
  }
}

const readers = new Map<string, ReaderStore>();
function pruneReaders() {
  const inactive = [...readers].filter(([, reader]) => !reader.active);
  let count = inactive.length;
  let size = inactive.reduce((n, [, reader]) => n + reader.retainedSize, 0);
  for (const [key, reader] of inactive) {
    if (count <= 8 && size <= 32 * 1024 * 1024) break;
    size -= reader.retainedSize; readers.delete(key);
    count--;
  }
}
export function readerFor(key: string, source: TraceSource): ReaderStore {
  let reader = readers.get(key);
  if (!reader) reader = new ReaderStore(source);
  else reader.setSource(source);
  readers.delete(key); readers.set(key, reader);
  return reader;
}
