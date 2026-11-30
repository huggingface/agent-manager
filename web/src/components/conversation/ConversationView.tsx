import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../api';
import type { OutputVersion, SubAgentEntry, TraceHit, TraceSearch, TraceTurn } from '../../api';
import { useSeenLatest } from '../useSeenLatest';
import { answerMatches } from '../../lib/unread';

/**
 * The unread cursor for one session, as the reader needs it.
 *
 * The reader proves it is showing this exact reply by hashing what it rendered
 * and comparing against `version.hash`, so a reader still displaying turn N
 * cannot acknowledge an N+1 the poll had already learned about.
 */
export interface ConversationSeen {
  version: (OutputVersion & { id: string }) | null;
  onSeen: (marks: (OutputVersion & { id: string })[]) => Promise<boolean> | void;
}
import { holdsPrompt, reconcileTrace } from '../../lib/readerModel';
import {
  HISTORY_MAX_EXCHANGES, HISTORY_TARGET_EXCHANGES, useTraceWindows,
  type TraceHeadInfo, type TraceSource,
} from '../../lib/traceWindows';
import { readerFor } from '../../lib/readerStore';

/** The session's transcript, as the main reader reads it. */
const sessionSource = (id: string): TraceSource => ({
  window: (req, bytes, min, signal) => api.getTraceWindow(id, req, bytes, min, signal),
  summary: (signal) => api.getTraceSummary(id, signal),
});
const readerKey = (id: string) => `session:${id}`;

/** Read this session's first transcript window into the shared store before the
 *  reader is ever shown (TerminalPane). One bounded read; see `prewarm`. */
export function prewarmConversation(id: string): void {
  readerFor(readerKey(id), sessionSource(id)).prewarm();
}

/** Longest a cold reader will hold its first transcript back (see `preparing`). */
const PREPARE_MAX_MS = 2_000;
/** Exchanges rendered around an old hit. The window the server points at is
 * bounded already; this bounds the DOM as well, and the hit is its last turn. */
const HIT_CONTEXT_EXCHANGES = 30;
import type { Session } from '../../types';
import { isRemote } from '../../types';
import {
  buildPendingPrompt, discardPendingAttachment, discardPendingAttachments,
  filesFromTransfer, pendingAttachmentsFromFiles, revokePendingAttachments,
  transferMayContainFile, uploadPendingAttachments,
} from '../../lib/attachments';
import type { PendingAttachment, PendingPrompt } from '../../lib/attachments';
import { recallReading, rememberReading } from './readingPosition';
import { useDraft } from './useDraft';
import { keepLeadKey, splitExchanges, type LeadKey } from './exchanges';
import { searchIndex } from './readerSearch';
import { useVirtualRows } from './useVirtualRows';
import { cachedRoster, loadRoster } from '../../lib/subagentRoster';
import { anyMoving, byExchange, cachedDispatches, loadDispatches, type Dispatch } from '../../lib/dispatches';
import { serverReach } from '../../lib/serverReach';
import ExchangeView, { PendingExchange } from './Exchange';
import Attachments from '../Attachments';
import Composer from './Composer';
import InputRequiredNotice from './InputRequiredNotice';
import { writePaneMode } from '../../lib/paneMode';

/** The reader owns presentation and draft state. The store owns the transcript;
 * the virtual list owns measurement. Neither requires a terminal attachment. */
/**
 * How close to the end still counts as being AT the end, in pixels.
 *
 * This is a GEOMETRY tolerance and nothing else: a settled scroller is not
 * always on an integer — device-pixel rounding and zoom leave a pixel or two —
 * and that has to read as "at the end" or new output would stop scrolling into
 * view. It decides when a reader has ARRIVED back at the end.
 *
 * It is deliberately not what grants permission to leave. Making a distance the
 * price of leaving is a bug this file had twice: at 48px a 20px wheel notch was
 * erased before the next one arrived, and at 4px a 3px notch still was. Any
 * threshold has that shape, because `hold()` in useVirtualRows resets a
 * following reader to the end between notches, so an increment smaller than the
 * threshold can never accumulate into one larger than it. Leaving is decided by
 * whether the reader MOVED UP within the scroll range available to it, below.
 */
const AT_END_PX = 4;

export default function ConversationView({
  session, paused, isMobile, readOnly, onHandover, searchOpen, onCloseSearch, onAttachPicker, onHead, seen,
}: {
  session: Session;
  paused?: boolean;
  isMobile?: boolean;
  readOnly?: boolean;
  onHandover?: () => void;
  searchOpen?: boolean;
  onCloseSearch?: () => void;
  onAttachPicker?: (picker: { open: () => void; disabled: boolean; reason?: string } | null) => void;
  onHead?: (head: TraceHeadInfo | null) => void;
  /**
   * The unread cursor for this session, when the app is tracking one. The
   * reader is the surface that shows a reply in full, so it is where a long
   * answer the Overview had to clip can actually be acknowledged.
   *
   * `clip` is the Overview digest's copy of the same reply, used only to check
   * the two surfaces are talking about the same one — the identity itself is
   * `version`, which the server produced. Without that check a reader still
   * showing turn N could acknowledge an N+1 the poll had already learned about
   * and the operator had never seen.
   */
  seen?: ConversationSeen;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  /** Where this scroller was at the previous scroll event. Compared against the
   *  scroll range that exists now, it separates a person scrolling up from the
   *  browser clamping the position when that range shrinks. See onScroll. */
  const lastTop = useRef(0);
  const [atLatest, setAtLatest] = useState(true);
  const touched = useRef(false);
  const [query, setQuery] = useState('');
  const q = useDeferredValue(query.trim().toLowerCase());
  const [hit, setHit] = useState(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useDraft(session.id, inputRef);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentDrop, setAttachmentDrop] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  /** The prompt just sent, and `after`: where the conversation ended when it
   *  went out, so the echo can only be retired by an exchange newer than that. */
  const [sent, setSent] = useState<(PendingPrompt & { at: number; after: number }) | null>(null);
  const allowAttachments = !readOnly && !isRemote(session.cli);
  const [openWork, setOpenWork] = useState(new Map<string, boolean>());
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  /**
   * Whole-conversation search, and the old part of the conversation a result
   * opens. Both are deliberately separate from the reader's live history: the
   * scan is an explicit action that reads the transcript, and a result opens an
   * explicit historical window rather than paging the live store back to it.
   */
  const [scan, setScan] = useState<{
    q: string; state: 'searching' | 'done' | 'failed'; hits: TraceHit[];
    next: string | null; complete: boolean; clipped: boolean; error?: string;
  } | null>(null);
  const [historic, setHistoric] = useState<{
    hit: TraceHit; turns: TraceTurn[]; loading: boolean; error?: string } | null>(null);
  const beforeHit = useRef<{ end: boolean; key?: string; offset?: number } | null>(null);
  const scanRun = useRef(0);
  const scanAbort = useRef<AbortController | null>(null);
  const hitAbort = useRef<AbortController | null>(null);

  const src = useMemo(() => sessionSource(session.id), [session.id]);
  const onReset = useCallback(() => { following.current = true; setAtLatest(true); }, []);
  // The main reader asks for a useful amount of recent conversation up front.
  // Child transcripts and previews deliberately do not (see the hook).
  // Set once the virtual rows exist (below); a prepend is announced before the
  // render that shows it, which is when the first row's anchor must switch.
  const beforePrepend = useRef<() => void>();
  const onPrepend = useCallback(() => beforePrepend.current?.(), []);
  const reader = useTraceWindows(src, readerKey(session.id), { paused, onReset, onPrepend, history: HISTORY_TARGET_EXCHANGES });
  const { head, error, phase, loading, notice, version, atStart, blocked, loadOlder, loadNewer, reload } = reader;
  // The automatic recent-history fill is loading too, and the row that says
  // so is the same row.
  const fillingHistory = reader.fill === 'filling';
  const loadingEarlier = loading === 'tail' || loading === 'before';
  const turns = reader.turns.current;
  // A cold reader can open mid-turn; that exchange keeps its key while the
  // pages above it, and finally its prompt, arrive (see keepLeadKey).
  const leadKey = useRef<LeadKey>(null);
  const exchanges = useMemo(() => keepLeadKey(splitExchanges(turns), leadKey), [turns]);
  const index = useMemo(() => searchIndex(exchanges), [exchanges]);
  const shown = useMemo(() => exchanges.map((x, n) => ({ x, n })).filter(({ n }) => !q || index[n].includes(q)), [exchanges, index, q]);
  const keys = useMemo(() => shown.map(({ x }) => x.key), [shown]);
  const virtual = useVirtualRows(keys, scroller, following);
  beforePrepend.current = virtual.pinFirstRowBottom;
  const keysRef = useRef(keys); keysRef.current = keys;
  /**
   * A cold reader shows "Opening the conversation…" only until its FIRST window
   * lands, and then shows that window at once.
   *
   * It used to hold the transcript back until older pages filled the screen, so
   * the first page was never two messages and empty space. That cost a cold open
   * a dozen sequential page reads — about two seconds on a large trace — before
   * any text. The latest exchange is what someone opening the reader came for,
   * so it is shown as soon as it is here; bottom-anchoring keeps it still while
   * older history fills in above (readerFirstViewport.test.mjs pins both). The
   * deadline remains for a source that never answers.
   */
  const [preparing, setPreparing] = useState(() => !reader.turns.current.length);
  // A terminal redraw is not evidence of work. Only transcript lifecycle
  // events light the working line; connection/recovery is separate chrome.
  const live = !!(session.running || head?.interaction) && reader.activityConfirmed && head?.activity === 'working' && !(head.interaction ? head.interaction.requests.length : session.inputRequired);
  const [roster, setRoster] = useState<SubAgentEntry[] | null>(() => cachedRoster(session.id));
  useEffect(() => {
    if (paused) return;
    let alive = true;
    const tick = () => loadRoster(session.id, true).then((agents) => { if (alive) setRoster(agents); }).catch(() => {});
    void tick();
    const timer = session.running ? window.setInterval(tick, 15_000) : undefined;
    const offBack = serverReach.onBack(() => { void tick(); });
    return () => { alive = false; window.clearInterval(timer); offBack(); };
  }, [session.id, session.running, paused]);

  // The sessions this one launched or prompted, from the start of the loaded
  // window on. Asked again while this session works (it may dispatch more) and
  // while anything it dispatched is still moving — a peer keeps working after
  // the turn that sent it work has ended. `since` is rounded to the minute so a
  // window that grows by a turn does not refetch.
  const firstStart = exchanges.find((x) => x.startTs)?.startTs || 0;
  const since = firstStart ? Math.floor(firstStart / 60_000) * 60_000 - 60_000 : 0;
  const [dispatches, setDispatches] = useState<Dispatch[] | null>(() => cachedDispatches(session.id));
  const moving = useMemo(() => anyMoving(dispatches || []), [dispatches]);
  useEffect(() => {
    if (paused || !since) return;
    let alive = true;
    const tick = (force: boolean) => loadDispatches(session.id, since, force)
      .then((list) => { if (alive) setDispatches(list); }).catch(() => {});
    void tick(false);
    const timer = session.running || moving ? window.setInterval(() => tick(true), session.running ? 10_000 : 15_000) : undefined;
    // A dispatch judged during a server outage (its target stopped, its turn
    // cut off) reads as failed and is no longer moving, so nothing asked
    // again: the card stayed red after the agents resumed, until a reload.
    const offBack = serverReach.onBack(() => { void tick(true); });
    return () => { alive = false; window.clearInterval(timer); offBack(); };
  }, [session.id, session.running, paused, since, moving]);
  const dispatchesOf = useMemo(() => byExchange(exchanges, dispatches || []), [exchanges, dispatches]);

  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => () => discardPendingAttachments(session.id, attachmentsRef.current), [session.id]);
  const updateAttachment = (key: string, patch: Partial<PendingAttachment>) => {
    setAttachments((current) => {
      const next = current.map((item) => item.key === key ? { ...item, ...patch } : item);
      attachmentsRef.current = next; return next;
    });
  };
  const addAttachments = (files: File[]) => {
    if (!allowAttachments || sending || !files.length) return;
    const next = pendingAttachmentsFromFiles(files, attachmentsRef.current.length);
    attachmentsRef.current = [...attachmentsRef.current, ...next.attachments];
    setAttachments(attachmentsRef.current); setAttachmentError(next.error);
    void uploadPendingAttachments(session.id, next.attachments, updateAttachment).catch(() => {});
  };
  const removeAttachment = (key: string) => {
    if (sending) return;
    const removed = attachmentsRef.current.find((item) => item.key === key);
    if (removed) discardPendingAttachment(session.id, removed);
    attachmentsRef.current = attachmentsRef.current.filter((item) => item.key !== key);
    setAttachments(attachmentsRef.current); setAttachmentError(null);
  };
  const retryAttachment = (key: string) => {
    const attachment = attachmentsRef.current.find((item) => item.key === key);
    if (attachment && !sending) void uploadPendingAttachments(session.id, [attachment], updateAttachment).catch(() => {});
  };
  // Retire the optimistic echo once the transcript carries what was sent.
  //
  // What came back has to CONTAIN what was sent, not start with it. The harness
  // records a prompt with whatever was already on its input line in front of
  // it, and there are two ways that happens: a line the operator half-typed in
  // the terminal pane and never submitted, and Claude Code's `<pasted_content>`
  // wrapper around any multi-line paste. Against `startsWith` both read as a
  // different prompt, so the echo was never retired here and the operator saw
  // their message twice — the transcript's copy and the echo — until something
  // else cleared it.
  //
  // Whitespace is squeezed because a multi-line paste comes back reflowed.
  //
  // Containment alone is not enough to say the message arrived. A short
  // follow-up is easily a substring of the prompt before it — "the login guide"
  // after "should we ship the login guide today?" — and a recency window alone
  // still reaches back over that prompt, so the echo retired on sight and the
  // message was missing until the transcript caught up. So the exchange that
  // retires it must be NEWER than the one the conversation ended on when it was
  // sent. Both timestamps come from the transcript, so no clock is compared
  // against the browser's.
  useEffect(() => {
    const last = exchanges[exchanges.length - 1];
    const text = last?.prompt?.blocks.filter((b) => b.type === 'text').map((b) => 'text' in b ? b.text : '').join('').trim();
    const squeeze = (value: string) => value.replace(/\s+/g, ' ').trim();
    const startTs = last?.startTs || 0;
    if (sent && startTs > sent.after && startTs >= sent.at - 60_000
      && text && squeeze(text).includes(squeeze(sent.text))) setSent(null);
  }, [exchanges, sent]);
  const latest = () => {
    following.current = true; setAtLatest(true); touched.current = true;
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  };
  const send = async () => {
    const text = draft.trim(), batch = attachmentsRef.current;
    if ((!text && !batch.length) || sending || batch.some((item) => !item.attachment) || head?.interaction?.canSend === false) return;
    const uploaded = batch.map((item) => item.attachment!);
    const optimistic = buildPendingPrompt(session.cli, text, uploaded);
    setSending(true); setFailed(null); setDraft('');
    setSent({ ...optimistic, at: Date.now(), after: exchanges[exchanges.length - 1]?.startTs || 0 });
    if (inputRef.current) inputRef.current.style.height = 'auto';
    latest();
    try {
      await api.sendInput(session.id, text, batch.map((item) => item.attachment!.id));
      revokePendingAttachments(batch); attachmentsRef.current = []; setAttachments([]); setAttachmentError(null);
      void reload();
    } catch (error) {
      setSent(null); setDraft(text);
      setFailed(error instanceof Error ? error.message : 'Failed to reach the agent. Your draft is safe.');
    } finally { setSending(false); }
  };

  // Search navigates matching exchanges in the LOADED history. Only visible
  // matches render markdown, and navigation moves this scroller alone.
  const beforeSearch = useRef<{ key: string; offset: number; end: boolean } | null>(null);
  const changeQuery = (value: string) => {
    // Capture before filtering commits: the virtual list's layout effect will
    // otherwise replace the anchor with a row from the filtered results.
    if (value.trim() && !beforeSearch.current) beforeSearch.current = {
      key: virtual.anchor.current?.key || '', offset: virtual.anchor.current?.offset || 0, end: following.current,
    };
    setQuery(value);
  };
  useEffect(() => {
    if (q) {
      following.current = false; setAtLatest(false); setHit(0); virtual.scrollTo(0);
    } else if (beforeSearch.current) {
      const saved = beforeSearch.current; beforeSearch.current = null;
      if (saved.end) latest(); else virtual.scrollTo(keys.indexOf(saved.key), saved.offset);
    }
  }, [q]); // navigation is intentional only on a changed query
  const nextHit = (direction: number) => {
    if (!shown.length) return;
    const next = (hit + direction + shown.length) % shown.length;
    setHit(next); virtual.scrollTo(next);
  };

  // ---- whole-conversation search -------------------------------------------
  // The instant filter above stays exactly as it was. This is the separate,
  // explicit action for everything older than the loaded stretch: it is started
  // by a button or ⌘/Ctrl+Enter, never by typing, and each request is bounded
  // and continued with a cursor. Results are bound to the query and the run
  // that asked for them, so a late answer to an abandoned query is dropped.
  const stopScan = useCallback(() => {
    scanRun.current++;
    scanAbort.current?.abort(); scanAbort.current = null;
  }, []);
  const runScan = async (more = false) => {
    const text = query.trim();
    if (!text) return;
    stopScan();
    const run = scanRun.current;
    const cursor = more ? scan?.next ?? null : null;
    const controller = new AbortController();
    scanAbort.current = controller;
    setScan((prev) => ({
      q: text, state: 'searching', clipped: prev && more ? prev.clipped : false,
      hits: more && prev && prev.q === text ? prev.hits : [], next: null, complete: false,
    }));
    try {
      const page: TraceSearch = await api.searchTraceHistory(
        session.id, text, cursor, head?.generation, controller.signal);
      if (run !== scanRun.current) return;                  // a newer query won
      setScan((prev) => ({
        q: text, state: 'done',
        hits: [...(more && prev && prev.q === text ? prev.hits : []), ...page.hits],
        next: page.next, complete: page.complete && !page.next,
        clipped: (more && prev ? prev.clipped : false) || page.clipped,
      }));
    } catch (error) {
      if (run !== scanRun.current) return;
      setScan((prev) => ({
        q: text, state: 'failed', hits: prev?.q === text ? prev.hits : [], next: prev?.next ?? null,
        complete: false, clipped: !!prev?.clipped,
        error: error instanceof Error ? error.message : 'The search could not finish.',
      }));
    } finally { if (scanAbort.current === controller) scanAbort.current = null; }
  };
  const openHit = async (target: TraceHit) => {
    // Remember the live reading position explicitly before borrowing the
    // scroller. The virtual list cannot hold it for us: history keeps arriving
    // while the old window is up, and by the time we come back the row may be
    // outside the rendered window, where a measured correction has nothing to
    // measure. `scrollTo` is the same path a remembered position from a
    // previous session is restored through, and it survives re-measurement.
    if (!historic) beforeHit.current = following.current
      ? { end: true }
      : { end: false, key: virtual.anchor.current?.key || '', offset: virtual.anchor.current?.offset || 0 };
    hitAbort.current?.abort();
    const controller = new AbortController();
    hitAbort.current = controller;
    setHistoric({ hit: target, turns: [], loading: true });
    try {
      const page = await api.getTraceWindow(session.id,
        { at: 'before', cursor: target.window.cursor, generation: head?.generation },
        target.window.bytes, target.window.min, controller.signal);
      if (hitAbort.current !== controller) return;
      setHistoric({ hit: target, turns: reconcileTrace(page.turns), loading: false });
    } catch (error) {
      if (hitAbort.current !== controller) return;
      setHistoric({ hit: target, turns: [], loading: false,
        error: error instanceof Error ? error.message : 'That part of the conversation could not be read.' });
    }
  };
  const closeHistoric = () => {
    hitAbort.current?.abort(); hitAbort.current = null;
    setHistoric(null);
    const saved = beforeHit.current; beforeHit.current = null;
    if (!saved) return;
    // After the live rows are mounted again, not during this event.
    queueMicrotask(() => {
      if (saved.end) { latest(); return; }
      const index = keysRef.current.indexOf(saved.key);
      if (index >= 0) { virtual.scrollTo(index, saved.offset); setAtLatest(false); }
      else latest();
    });
  };
  // A historical window is read-only and detached: it never advances the live
  // cursor, and leaving it puts the reader back where it was.
  const historicExchanges = useMemo(
    () => (historic ? splitExchanges(historic.turns).slice(-HIT_CONTEXT_EXCHANGES) : []),
    [historic],
  );
  useEffect(() => {
    if (searchOpen) searchBox.current?.focus();
    else { setQuery(''); stopScan(); setScan(null); setHistoric(null); }
  }, [searchOpen, stopScan]);
  useEffect(() => () => { stopScan(); hitAbort.current?.abort(); }, [stopScan]);
  useEffect(() => { stopScan(); setScan(null); setHistoric(null); }, [session.id, stopScan]);
  useLayoutEffect(() => {
    // The hit is the last turn of its window, so the bottom of the list is it.
    if (historic && !historic.loading && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [historic]);

  const position = useRef<ReturnType<typeof recallReading>>(null);
  const restore = useRef({ done: false, hops: 0 });
  useEffect(() => {
    if (paused || !head || restore.current.done || q) return;
    const saved = recallReading(session.id);
    if (!saved || saved.end) { restore.current.done = true; return; }
    const found = shown.findIndex(({ x }) => x.startTs === saved.ts);
    if (found >= 0) { virtual.scrollTo(found, saved.off); setAtLatest(false); restore.current.done = true; return; }
    if (loading) return;
    if (atStart || blocked || error || restore.current.hops >= 6) {
      restore.current.done = true;
      setRestoreNotice('Your previous place is outside the loaded history. Load earlier turns to find it.');
      return;
    }
    restore.current.hops++; void loadOlder();
  }, [head, version, loading, paused, q, atStart, blocked, error, shown, session.id, loadOlder, virtual.scrollTo]);
  const capture = () => {
    if (!touched.current || q || historic) return;
    const at = virtual.anchor.current;
    const exchange = at && shown.find(({ x }) => x.key === at.key)?.x;
    if (following.current) position.current = { ts: 0, off: 0, end: true };
    else if (exchange?.startTs) position.current = { ts: exchange.startTs, off: at!.offset, end: false };
  };
  /**
   * A page of conversation, not a page of estimates.
   *
   * The exchange target is about how much HISTORY is available; this is about
   * whether the first thing shown fills the reader. They are different
   * questions — twenty one-line exchanges do not cover a tall window, and one
   * long answer covers it without giving any history — so both run, and each
   * stops on its own terms. Bounded by HISTORY_MAX_EXCHANGES, so short rows
   * cannot walk the whole transcript, and by `atStart`, so a genuinely short
   * conversation settles immediately.
   */
  const covered = () => {
    const el = scroller.current;
    return !!el && el.clientHeight > 0 && virtual.measuredHeight() >= el.clientHeight;
  };
  useLayoutEffect(() => {
    if (paused || atStart || blocked || error || !exchanges.length || covered()) return;
    reader.wantHistory(Math.min(HISTORY_MAX_EXCHANGES, exchanges.length + 8));
  }, [virtual.offsets, virtual.measuredHeight, exchanges.length, atStart, blocked, error, paused, reader.wantHistory]);
  useLayoutEffect(() => {
    if (!preparing) return;
    // The first window is here (or will not come): show what there is.
    if (exchanges.length || error || phase !== 'loading') setPreparing(false);
  }, [preparing, error, phase, exchanges.length]);
  useEffect(() => {
    if (!preparing) return;
    // The safety bound, for a first read that hangs.
    const timer = setTimeout(() => setPreparing(false), PREPARE_MAX_MS);
    return () => clearTimeout(timer);
  }, [preparing]);

  const settle = useRef<ReturnType<typeof setTimeout>>();
  const interact = () => { touched.current = true; virtual.cancelTarget(); };
  useEffect(() => () => { clearTimeout(settle.current); if (position.current) rememberReading(session.id, position.current); }, [session.id]);
  useLayoutEffect(() => {
    if (following.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [sent, live, session.inputRequired]);

  useEffect(() => {
    if (readOnly) { onAttachPicker?.(null); return; }
    onAttachPicker?.({ open: () => filePicker.current?.click(), disabled: sending || !allowAttachments,
      reason: !allowAttachments ? 'Files are not available for remote agents yet.' : sending ? 'Wait for this message to send' : 'Attach files' });
    return () => onAttachPicker?.(null);
  }, [onAttachPicker, sending, allowAttachments, readOnly]);
  const reportHead = useRef(onHead); reportHead.current = onHead;
  useEffect(() => { reportHead.current?.(head); }, [head]);
  useEffect(() => () => reportHead.current?.(null), []);

  // Acknowledging a reply from the reader needs the reader to be showing that
  // exact reply, not merely to be open on this session.
  //
  //   the last exchange is rendered — the list is virtual, so an exchange
  //     scrolled far out of view is not in the DOM and cannot be observed at all
  //   no search — a query shows matching older turns; the newest may not be
  //     among them, and a match is not the latest reply
  //   the rendered answer hashes to the version being acknowledged — the two
  //     surfaces parse the transcript separately, so this is what proves the
  //     reader has caught up rather than lagging a poll behind. It is an exact
  //     content identity, not a prefix: two replies routinely share their first
  //     few hundred characters, and a growing streaming answer differs only in
  //     the tail, which is precisely what a prefix cannot see.
  //
  // Only `text` blocks: thinking, tool calls and their results are not the
  // reply, and are not what the server hashed.
  const answerTexts = exchanges.length
    ? (exchanges[exchanges.length - 1].answer || [])
      .flatMap((t) => t.blocks || [])
      .filter((b) => b.type === 'text')
      .map((b) => (b as { text: string }).text || '')
    : [];
  const agrees = !!seen?.version && answerMatches(answerTexts, seen.version.hash);
  const canSee = !!(seen?.version && !q && agrees && exchanges.length);
  const seenRef = useSeenLatest({
    version: canSee && seen?.version ? seen.version : null,
    eligible: canSee,
    onSeen: seen?.onSeen || (() => {}),
  });

  return <div className={`cxv${attachmentDrop ? ' image-drop' : ''}`}
    onDragEnter={(event) => {
      if (allowAttachments && !sending && transferMayContainFile(event.dataTransfer)) {
        event.preventDefault(); setAttachmentDrop(true);
      }
    }}
    onDragOver={(event) => {
      if (allowAttachments && !sending && transferMayContainFile(event.dataTransfer)) {
        event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
      }
    }}
    onDragLeave={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setAttachmentDrop(false);
    }}
    onDrop={(event) => {
      if (!allowAttachments || sending || !transferMayContainFile(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); setAttachmentDrop(false);
      addAttachments(filesFromTransfer(event.dataTransfer));
    }}>
    <div className="cxv-bar cxv-status mono">
      <span>{head ? `${exchanges.length.toLocaleString()} turns loaded` : phase === 'loading' ? 'Reading transcript…' : 'Conversation'}</span>
      <span className="spacer" />
      {head && !atStart && <button className="cxv-mini" disabled={loadingEarlier || blocked} onClick={() => { following.current = false; void loadOlder(); }}>Earlier</button>}
      <button className="cxv-mini" onClick={() => { if (q) { setQuery(''); beforeSearch.current = null; } latest(); void loadNewer(); }} title="Follow the latest messages">{atLatest && !q ? 'At latest' : '↓ Latest'}</button>
      <button className="cxv-mini" onClick={() => void reload()} aria-label="Refresh transcript" title="Refresh transcript">↻</button>
    </div>
    {searchOpen && <div className="cxv-bar mono">
      <input ref={searchBox} className="cxv-search" aria-label="Search the conversation" placeholder="Search loaded conversation…" value={query}
        onChange={(event) => changeQuery(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Escape') { if (historic) closeHistoric(); else onCloseSearch?.(); return; }
          if (event.key !== 'Enter') return;
          // Enter walks the loaded matches, as it always has. Starting a scan of
          // the whole transcript is a different, deliberate keystroke, so an
          // edited query cannot start one by accident or start two at once.
          if (event.metaKey || event.ctrlKey) void runScan();
          else nextHit(event.shiftKey ? -1 : 1);
        }} />
      {q && <span className="cxv-hits">{shown.length ? `${Math.min(hit + 1, shown.length)}/${shown.length} turns` : 'No matches'}</span>}
      <button className="cxv-mini" disabled={!q || !shown.length} onClick={() => nextHit(-1)} aria-label="Previous matching turn">↑</button>
      <button className="cxv-mini" disabled={!q || !shown.length} onClick={() => nextHit(1)} aria-label="Next matching turn">↓</button>
      <button className="cxv-mini" disabled={!q || scan?.state === 'searching'} onClick={() => void runScan()}
        title="Search every message in this conversation, including history that is not loaded (⌘/Ctrl+Enter)">
        {scan?.state === 'searching' ? 'Searching all…' : 'Search all history'}</button>
      {scan?.state === 'searching' && <button className="cxv-mini" onClick={stopScan} aria-label="Cancel the whole-history search">Cancel</button>}
    </div>}
    <input ref={filePicker} className="image-file-input" type="file" multiple disabled={sending || !allowAttachments}
      onChange={(event) => { addAttachments(Array.from(event.currentTarget.files || [])); event.currentTarget.value = ''; }} />
    <div className="cxv-body cxv-windowed" ref={scroller} tabIndex={0} aria-label="Conversation transcript"
      onWheel={interact} onTouchStart={interact} onPointerDown={interact} onKeyDown={interact}
      onScroll={(event) => {
        const el = event.currentTarget;
        // A historical window borrows the scroller but is not the live
        // conversation: reading follow intent, an anchor or a saved position
        // out of its geometry would answer questions about the wrong content,
        // and leaving it would then land somewhere nobody asked for.
        if (historic) return;
        // Following is an intent, so only a move AWAY from the end may end it,
        // and "away" means this scroller moved UP — not that the distance to
        // its bottom grew. Those are different events and telling them apart is
        // the whole of #127: a reader following the end converges over several
        // passes (pin to the end, render the rows that lands on, measure them,
        // pin again), and in between the content below is still an estimate, so
        // the distance is briefly large while scrollTop has not moved at all.
        // Re-deriving the latch from that distance is what parked a following
        // reader a few hundred pixels short of the end. Attributing the scroll
        // event to the wheel that caused it is not an option: the scroll can be
        // dispatched before the wheel handler runs.
        //
        // So: leaving is "this scroller moved up", with no distance to reach,
        // which is what lets a one-pixel nudge count. That makes it essential
        // to know what else can move it up, and there is exactly one thing:
        // scrollTop is confined to [0, scrollHeight - clientHeight], so when
        // that range shrinks the browser CLAMPS the position down. Nobody
        // scrolled; the range moved under a scroller that was already at its
        // end. It shrinks whenever the content gets shorter OR the viewport
        // gets taller — expanding the reader pane, a phone keyboard closing,
        // an orientation change — and comparing heights catches only the first
        // of those. (Our own pinning is not a third case: it moves the scroller
        // DOWN.)
        //
        // So compare against where the previous position sits in the range that
        // exists NOW. A clamp lands exactly on that maximum and reads as no
        // movement, while a person's one-pixel nudge is still below it and
        // reads as movement. No dead zone, and unlike a height comparison this
        // does not swallow a real scroll that happens to share an event with a
        // resize.
        //
        // Coming back is the opposite question — has it arrived at the end —
        // and that one is geometry, so it uses the tolerance. It also requires
        // moving DOWN, so a reader that has just nudged one pixel up, and is
        // therefore still inside the tolerance, is not immediately recaptured.
        const maxTop = el.scrollHeight - el.clientHeight;
        const wasTop = Math.min(lastTop.current, maxTop);
        const far = maxTop - el.scrollTop >= AT_END_PX;
        const movedUp = el.scrollTop < wasTop - 0.5;
        const movedDown = el.scrollTop > wasTop + 0.5;
        if (following.current ? movedUp : (!q && !far && movedDown)) {
          following.current = !following.current;
          setAtLatest(following.current);
        }
        lastTop.current = el.scrollTop;
        virtual.onScroll(); capture();
        clearTimeout(settle.current); settle.current = setTimeout(() => { if (position.current) rememberReading(session.id, position.current); }, 150);
        if (touched.current && !q && el.scrollTop < 250 && !loadingEarlier) void loadOlder();
      }}>
      <div className="cxv-col">
        {error && <div className="cxv-msg bad mono" role="status">{error}{head ? ' · Your last read is still here.' : ''} <button className="cxv-mini" onClick={() => void reload()}>Retry now</button></div>}
        {(notice || restoreNotice) && <div className="cxv-msg mono" role="status">{notice || restoreNotice} <button className="cxv-mini" onClick={() => { reader.dismissNotice(); setRestoreNotice(null); }}>Dismiss</button></div>}
        {head && (() => {
          // Three states, one row. Only the middle one is actionable, and it is
          // the only one that looks it: the terminal states keep the row's size
          // and rhythm but neither the arrow nor the link colour, so "there is
          // no more" never reads as "click me and nothing happens".
          const done = atStart || blocked;
          const busy = loadingEarlier || fillingHistory;
          // The fill always tries to reach the latest prompt; when a cap or the
          // source stopped it first, the turn shown has no start above it, and
          // the row says so rather than looking like an ordinary partial view.
          const headless = !done && !busy && turns.length > 0 && !holdsPrompt(turns);
          return <button className={`cxv-msg mono cxv-top${done ? ' cxv-top-done' : ''}${busy ? ' cxv-top-busy' : ''}`}
            disabled={done || busy} onClick={() => { following.current = false; void loadOlder(); }}>
            {busy && <span className="cxv-top-spin" aria-hidden="true" />}
            {blocked ? 'Earlier history contains a record too large to display'
              : atStart ? 'Full history loaded'
              : busy ? 'Loading earlier turns…'
              : <><span className="cxv-top-arrow" aria-hidden="true">↑</span>Load earlier turns{headless ? ' · the start of this turn is not loaded' : ''}</>}
          </button>;
        })()}
        {head?.note && <div className="cxv-msg mono">{head.note}</div>}
        {q && <div className="cxv-msg mono">{shown.length} of {exchanges.length} loaded turns match{atStart ? '' : ' · Earlier history has not been searched'}</div>}
        {preparing && <div className="cxv-msg mono" role="status">Opening the conversation…</div>}
        {scan && <div className="cxv-scan mono">
          <div className="cxv-msg" role="status">
            {scan.state === 'searching' ? `Searching the whole conversation for “${scan.q}”…`
              : scan.state === 'failed' ? scan.error
              : scan.hits.length ? `${scan.hits.length}${scan.next ? '+' : ''} message${scan.hits.length === 1 ? '' : 's'} match “${scan.q}”`
              : scan.complete ? `No message in this conversation contains “${scan.q}”`
              : `No matches yet in the part searched so far`}
            {scan.clipped && ' · some very long messages were searched only as far as the reader displays them'}
            {!scan.complete && scan.state === 'done' && ' · not the whole conversation yet'}
            {' '}
            {scan.next && scan.state !== 'searching'
              && <button className="cxv-mini" onClick={() => void runScan(true)}>Keep searching earlier</button>}
            {scan.state === 'failed' && <button className="cxv-mini" onClick={() => void runScan()}>Try again</button>}
            <button className="cxv-mini" onClick={() => { stopScan(); setScan(null); closeHistoric(); }}>Clear</button>
          </div>
          {scan.hits.map((h, i) => <button key={`${h.window.cursor}:${h.id ?? i}:${h.ts ?? i}`}
            className={`cxv-hitrow${historic?.hit === h ? ' on' : ''}`} onClick={() => void openHit(h)}>
            <span className="cxv-hitwho">{h.role === 'user' ? 'you' : h.role === 'assistant' ? 'agent' : h.role}</span>
            <span className="cxv-hittext">
              {h.snippet.text.slice(0, h.snippet.at)}
              <mark>{h.snippet.text.slice(h.snippet.at, h.snippet.at + h.snippet.length)}</mark>
              {h.snippet.text.slice(h.snippet.at + h.snippet.length)}
            </span>
            {h.occurrences > 1 && <span className="cxv-hitwho">×{h.occurrences}</span>}
          </button>)}
        </div>}
        {historic && <div className="cxv-msg mono" role="status">
          Showing an older part of the conversation. The latest messages are not below this.
          {' '}<button className="cxv-mini" onClick={closeHistoric}>Back to the current view</button>
        </div>}
        {historic && <div className="cxv-rows">
          {historic.loading && <div className="cxv-msg mono" role="status">Reading that part of the conversation…</div>}
          {historic.error && <div className="cxv-msg bad mono" role="status">{historic.error}</div>}
          {historic.hit.clipped && !historic.loading && !historic.error && <div className="cxv-msg mono">
            This message is longer than the reader displays; the match may be in the part not shown.
          </div>}
          {historicExchanges.map((x, n) => <div key={`h:${x.key}`} data-x={x.key} data-historic="1">
            <ExchangeView x={x} n={n + 1} total={historicExchanges.length} q={scan?.q.toLowerCase() || undefined}
              baseModel={head?.model || undefined} open={false} onToggle={() => {}}
              turns={historic.turns} sessionId={session.id} live={false} roster={roster} />
          </div>)}
        </div>}
        <div hidden={!!historic}
          className={`${exchanges.length ? 'cxv-rows' : ''}${preparing ? ' cxv-preparing' : ''}`.trim() || undefined}
          ref={virtual.container}>
          <div aria-hidden="true" style={{ height: virtual.before }} />
          {shown.slice(virtual.start, virtual.end).map(({ x, n }) => <div key={x.key} data-x={x.key} data-row-key={x.key} ref={(node) => virtual.measure(x.key, node)}>
            <ExchangeView x={x} n={n + 1} total={exchanges.length} q={q || undefined} baseModel={head?.model || undefined}
              open={q ? undefined : openWork.get(x.key) || false} onToggle={() => setOpenWork((map) => new Map(map).set(x.key, !map.get(x.key)))}
              running={live && n === exchanges.length - 1 && !sent} turns={turns} sessionId={session.id} live={!!session.running && !paused} roster={roster}
              dispatches={dispatchesOf.get(x.key)}
              // The observer rides the newest exchange's ANSWER. Watching the
              // whole exchange would let a visible prompt, with its answer
              // thousands of pixels below the fold, clear the unread mark.
              answerRef={n === exchanges.length - 1 ? (node) => { seenRef.current = node; } : undefined} />
          </div>)}
          <div aria-hidden="true" style={{ height: virtual.after }} />
        </div>
        {sent && <PendingExchange text={sent.displayText} />}
        {!exchanges.length && !sent && <div className="cxv-welcome">
          <div>{phase === 'loading' ? 'Opening the conversation…' : error ? 'The transcript is temporarily unavailable.' : head && !atStart ? 'No messages in this stretch. Load earlier turns to continue reading.' : readOnly ? 'Nothing recorded yet.' : 'Start the conversation.'}</div>
          <p>{readOnly ? 'New messages will appear here when the trace updates.' : 'Send a prompt below. You don’t need to open the terminal first.'}</p>
        </div>}
        {!readOnly && !!(head?.interaction ? head.interaction.requests.length : session.inputRequired) && <InputRequiredNotice
          input={session.inputRequired || {kind:head?.interaction?.requests[0]?.kind || 'confirmation',cli:session.cli,confidence:'high',detectedAt:''}}
          requests={head?.interaction?.requests} sessionId={session.id} onAnswered={() => void reload()} onOpenTerminal={() => writePaneMode('terminal')} />}
        {head?.interaction?.error && <div className="cxv-note" role="alert">{head.interaction.error}</div>}
      </div>
    </div>
    {!readOnly && <Composer className="cxv-live" containerClassName="cxv-composer" draft={draft} sending={sending} isMobile={isMobile} inputRef={inputRef}
      canSend={head?.interaction?.canSend !== false && (!!draft.trim() || attachments.length > 0) && attachments.every((item) => !!item.attachment)}
      above={<Attachments showPicker={false} attachments={attachments} disabled={sending || !allowAttachments}
        disabledReason={!allowAttachments ? 'Files are not available for remote agents yet.' : undefined} onFiles={addAttachments} onRemove={removeAttachment} onRetry={retryAttachment} />}
      onChange={setDraft} onSend={send} onPasteFiles={allowAttachments ? addAttachments : undefined} />}
    {(attachmentError || failed) && <div className="ov-note cxv-note" role="alert">{attachmentError || failed}</div>}
    {onHandover && <div className="cxv-foot mono"><span className="spacer" /><button className="cxv-mini" onClick={onHandover}>Continue in a new agent ↗</button></div>}
  </div>;
}
