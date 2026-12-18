import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import type { BoardInfo, Cli, LaunchChoice, MoveTarget, Group, Session, Tree } from '../types';
import { creatable, isPassive, isRemote } from '../types';
import * as api from '../api';
import Logo from './Logo';
import StateLogo from './StateLogo';
import RowMarkLegend from './RowMarkLegend';
import DeprecatedNotice, { cliNotice } from './DeprecatedNotice';
import NewSession from './NewSession';
import FolderPicker from './FolderPicker';
import LaunchField from './LaunchField';
import Attachments from './Attachments';
import {
  attachmentFileError, discardPendingAttachment, discardPendingAttachments, filesFromTransfer,
  pendingAttachmentsFromFiles, revokePendingAttachments, transferMayContainFile, uploadPendingAttachments,
} from '../lib/attachments';
import type { PendingAttachment } from '../lib/attachments';
import { canPin, partitionByPin, pinAfterDrop } from '../lib/pinned';
import { rowMark, deliveryTitle } from '../lib/rowMark';
import { PinGlyph, SlidersGlyph, SunGlyph, MoonGlyph, CloseGlyph, PencilGlyph, StopGlyph, PlayGlyph, UpGlyph, TrashGlyph, GridGlyph, PlusGlyph, AmMark, EyeGlyph, EyeOffGlyph, BoardGlyph } from './icons';

import { dropZone, backgroundAnchor, isBackgroundTarget } from './sidebar-dnd';
import type { Zone, Kind } from './sidebar-dnd';

export interface QuickStartAttachmentOptions {
  sessionId: string | null;
  attachments: PendingAttachment[];
  onSessionCreated: (id: string) => void;
}

export interface BoardCreateChoice {
  skipPersonalAutoLink?: boolean;
  extraBoardIds?: string[];
}

// Folded groups, remembered across reloads.
const COLLAPSED_KEY = 'am-collapsed';

const fmtAgo = (ts?: number) => {
  if (!ts) return '';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
};

export default function Sidebar({
  clis, tree, activeRef, focusedId, defaultPath, ages, unread, settling,
  onActivate, onOpenSession, onNewSession, onNewGroup, onRenameGroup, onRenameSession, onDeleteGroup,
  onArchiveSession, onUnarchiveSession, onSetRemotePaused, onDeleteSession, onTraceHandover, handoverFor, onHandoverHandled, onMove, onDragState, onOpenSettings, previewBar, theme, onToggleTheme, onQuickStart,
  onPrepareQuickStart,
  onAbandonQuickStart,
  archived, retired, showArchived, onToggleArchived,
  overviewHidden, onToggleOverviewHidden, onPinSession, onPinGroup,
  onOpenBoards, boardUnread = 0, boards = [], unifiedBar = false,
}: {
  clis: Cli[];
  tree: Tree;
  activeRef: string | null;
  focusedId: string | null;
  defaultPath: string;
  ages?: Record<string, number>; // session id -> last activity ts (ms)
  /** Sessions with a reply not yet read; drives the accent frame (#242). */
  unread?: Set<string>;
  /** Just stopped working; meta not caught up yet (lib/rowMark.ts). */
  settling?: Set<string>;
  onActivate: (ref: string) => void;
  onOpenSession: (sessionId: string, groupId?: string) => void;
  onOpenSettings: () => void;
  /** Dev-preview Spaces only: what code runs, and a quick switch. */
  previewBar?: ReactNode;
  onNewSession: (name: string, cli: string, path: string, groupId?: string, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => void;
  onNewGroup: (name: string, cart?: { cli: string; count: number }[], path?: string, boardChoice?: BoardCreateChoice) => void | Promise<void>;
  onRenameGroup: (id: string, name: string) => void;
  onRenameSession: (id: string, name: string) => void;
  onDeleteGroup: (id: string) => void;
  // Archiving hides shared tasks, or stops legacy agents, and removes the row; it is
  // also the only route to deleting one (the server enforces that).
  onArchiveSession: (id: string) => void;
  onUnarchiveSession: (id: string) => void;
  onSetRemotePaused: (id: string, paused: boolean) => void;
  onDeleteSession: (id: string) => void;
  // Continuing from a trace is triggered on the trace's own pane now, but the
  // prefilled create panel it opens lives here — so the request arrives as an
  // id, and is handed back once this has acted on it.
  onTraceHandover: (id: string) => Promise<{ path: string; sessionId?: string | null }>;
  handoverFor: string | null;
  onHandoverHandled: () => void;
  onMove: (ref: string, to: MoveTarget) => void;
  onDragState?: (ref: string | null) => void; // lets the stage offer per-tile drop targets
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenBoards?: () => void;
  boardUnread?: number;
  /** The unified top bar holds the logo, settings, light/dark and the board switch. */
  unifiedBar?: boolean;
  boards?: BoardInfo[];
  onQuickStart: (cli: string, prompt: string, name?: string, path?: string, attachmentOptions?: QuickStartAttachmentOptions, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => Promise<void>;
  // Creating a session up front so an attachment has somewhere to go (#76).
  // Nothing to do with the row's controls, which is why both survive the same
  // resolution.
  onPrepareQuickStart: (cli: string, name?: string, path?: string, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => Promise<Session>;
  onAbandonQuickStart: (id: string) => Promise<void>;
  // Everything kept out of the working list, by either road…
  archived: Set<string>;
  // …and the subset the operator archived on purpose. Only these can be
  // deleted; the rest are merely quiet and are offered the archive instead.
  retired: Set<string>;
  showArchived: boolean;
  onToggleArchived: () => void;
  // Refs hidden from the OVERVIEW. The sidebar keeps showing them — it is where
  // you hide a group and the only way back to one — so this only drives the
  // per-group button.
  overviewHidden: Set<string>;
  onToggleOverviewHidden: (ref: string, hidden: boolean) => void;
  onPinSession: (id: string, pinned: boolean) => void;
  onPinGroup: (id: string, pinned: boolean) => void;
}) {
  const [panel, setPanel] = useState<'none' | 'create' | 'quick'>('none');
  const [quickMode, setQuickMode] = useState<'agent' | 'group'>('agent');
  const [quickCli, setQuickCli] = useState<string | null>(null);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [quickName, setQuickName] = useState('');
  const [quickLoc, setQuickLoc] = useState('.');
  // Model / effort for the agent about to be created; reset with the CLI.
  const [quickLaunch, setQuickLaunch] = useState<LaunchChoice>({});
  useEffect(() => { setQuickLaunch({}); }, [quickCli]);
  // Optional board links when creating a local agent or group from AM's modal.
  // Personal starts checked when auto-link is on, but can always be unchecked per creation.
  const [quickBoardIds, setQuickBoardIds] = useState<Set<string>>(() => new Set());
  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const personalAutoLink = !!personalBoard && personalBoard.autoLink !== false;
  const selectableBoards = useMemo(
    () => boards.filter((b) => b.personal || b.hasInvite),
    [boards],
  );
  const defaultBoardIds = () => {
    const init = new Set<string>();
    if (personalBoard && personalAutoLink) init.add(personalBoard.id);
    return init;
  };
  const toggleQuickBoard = (id: string) => {
    if (personalBoard && id === personalBoard.id) resetQuickTarget();
    setQuickBoardIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const buildBoardChoice = (): BoardCreateChoice | undefined => {
    const skipPersonalAutoLink = !!(personalBoard && personalAutoLink && !quickBoardIds.has(personalBoard.id));
    const extraBoardIds = selectableBoards
      .filter((b) => quickBoardIds.has(b.id) && !(b.personal && personalAutoLink))
      .map((b) => b.id);
    if (!skipPersonalAutoLink && !extraBoardIds.length) return undefined;
    return {
      ...(skipPersonalAutoLink ? { skipPersonalAutoLink: true } : {}),
      ...(extraBoardIds.length ? { extraBoardIds } : {}),
    };
  };
  const [quickError, setQuickError] = useState<string | null>(null);
  const [quickImages, setQuickImages] = useState<PendingAttachment[]>([]);
  const quickImagesRef = useRef<PendingAttachment[]>([]);
  const [quickSessionId, setQuickSessionId] = useState<string | null>(null);
  const quickSessionIdRef = useRef<string | null>(null);
  const quickPrepareRef = useRef<Promise<Session> | null>(null);
  const quickGenerationRef = useRef(0);
  const [quickSending, setQuickSending] = useState(false);
  const [quickDrop, setQuickDrop] = useState(false);
  // When creation was launched from a group's + the new agent lands there.
  const [createTarget, setCreateTarget] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupLoc, setGroupLoc] = useState(defaultPath || '.');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [editRef, setEditRef] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  // Which groups are folded. Kept per browser (like the theme and the zoom):
  // it's how you've arranged THIS screen, and a phone and a desktop want
  // different answers.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : []);
    } catch { return new Set(); }
  });
  useEffect(() => {
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed])); } catch { /* private mode */ }
  }, [collapsed]);
  const [dragRef, setDragRef] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ ref: string; zone: Zone } | null>(null);

  const sessById = useMemo(() => Object.fromEntries(tree.sessions.map((s) => [s.id, s])), [tree.sessions]);
  const groupById = useMemo(() => Object.fromEntries(tree.groups.map((g) => [g.id, g])), [tree.groups]);

  // ---- pinning ----
  // The rules, and the reasoning behind each, live in lib/pinned.ts so they can
  // be read and tested in one piece rather than inferred from three components.
  // This is the wiring.
  const blocks = useMemo(
    () => partitionByPin(tree.order, tree.sessions, tree.groups),
    [tree.order, tree.sessions, tree.groups],
  );
  const colorOf = useMemo(() => Object.fromEntries(clis.map((c) => [c.id, c.color])), [clis]);
  const noticeOf = (cli: string) => cliNotice(cli, clis);
  const quickFilesBlocked = quickImages.some((image) => !image.attachment);

  useEffect(() => { quickImagesRef.current = quickImages; }, [quickImages]);

  const rememberQuickSession = (id: string | null) => {
    quickSessionIdRef.current = id;
    setQuickSessionId(id);
  };

  const updateQuickImage = (key: string, patch: Partial<PendingAttachment>) => {
    setQuickImages((current) => {
      const next = current.map((image) => image.key === key ? { ...image, ...patch } : image);
      quickImagesRef.current = next;
      return next;
    });
  };
  const abandonQuickTarget = (
    sessionId: string | null,
    preparing: Promise<Session> | null,
    attachments: PendingAttachment[],
  ) => {
    discardPendingAttachments(sessionId || '', attachments);
    const discard = sessionId
      ? onAbandonQuickStart(sessionId)
      : preparing?.then((created) => onAbandonQuickStart(created.id));
    // App owns the visible cleanup error because this panel is intentionally
    // already gone. The server-side condition makes this safe if the operator
    // opened the target while its upload was still pending.
    void discard?.catch(() => {});
  };
  useEffect(() => () => {
    abandonQuickTarget(
      quickSessionIdRef.current,
      quickPrepareRef.current,
      quickImagesRef.current,
    );
  }, []);
  const prepareQuickTarget = async (generation: number) => {
    if (quickSessionIdRef.current) return quickSessionIdRef.current;
    if (!quickCli || isRemote(quickCli)) throw new Error('Choose a local agent before attaching files.');
    if (!quickPrepareRef.current) {
      quickPrepareRef.current = onPrepareQuickStart(
        quickCli, quickName.trim(), quickLoc, quickLaunch, buildBoardChoice(),
      );
    }
    const preparing = quickPrepareRef.current;
    try {
      const created = await preparing;
      if (generation === quickGenerationRef.current) rememberQuickSession(created.id);
      return created.id;
    } catch (error) {
      if (quickPrepareRef.current === preparing) quickPrepareRef.current = null;
      throw error;
    }
  };
  const startQuickUploads = (attachments: PendingAttachment[]) => {
    const uploadable = attachments.filter((attachment) => !attachmentFileError(attachment.file));
    if (!uploadable.length) return;
    const generation = quickGenerationRef.current;
    void (async () => {
      let sessionId: string;
      try {
        sessionId = await prepareQuickTarget(generation);
      } catch (error) {
        if (generation !== quickGenerationRef.current) return;
        const message = error instanceof Error ? error.message : 'Could not prepare an agent for this upload.';
        for (const attachment of uploadable) updateQuickImage(attachment.key, { status: 'error', error: message });
        setQuickError(message);
        return;
      }
      if (generation !== quickGenerationRef.current) return;
      setQuickError(null);
      await uploadPendingAttachments(sessionId, uploadable, updateQuickImage).catch(() => {
        // Each failed chip keeps the exact server or connection error and retry action.
      });
    })();
  };
  const addQuickImages = (files: File[]) => {
    if (quickSending) return;
    const next = pendingAttachmentsFromFiles(files, quickImagesRef.current.length);
    const merged = [...quickImagesRef.current, ...next.attachments];
    quickImagesRef.current = merged;
    setQuickImages(merged);
    setQuickError(next.error);
    startQuickUploads(next.attachments);
  };
  const removeQuickImage = (key: string) => {
    if (quickSending) return;
    setQuickImages((current) => {
      const removed = current.find((image) => image.key === key);
      if (removed) discardPendingAttachment(quickSessionIdRef.current || '', removed);
      const next = current.filter((image) => image.key !== key);
      quickImagesRef.current = next;
      return next;
    });
    setQuickError(null);
  };
  const retryQuickImage = (key: string) => {
    const image = quickImagesRef.current.find((item) => item.key === key);
    if (!image || quickSending) return;
    startQuickUploads([image]);
  };
  // A retry may reuse uploaded ids only while it still targets the same
  // server-created session. Changing its identity starts a fresh target.
  const resetQuickTarget = () => {
    const sessionId = quickSessionIdRef.current;
    const preparing = quickPrepareRef.current;
    const attachments = quickImagesRef.current;
    quickGenerationRef.current += 1;
    quickPrepareRef.current = null;
    rememberQuickSession(null);
    abandonQuickTarget(sessionId, preparing, attachments);
    setQuickImages((current) => {
      const next = current.map((image) => image.attachment
        ? { ...image, attachment: undefined, status: 'pending' as const, error: undefined }
        : image);
      quickImagesRef.current = next;
      return next;
    });
  };

  // A trace pane asked to be continued in a new agent: open the create panel
  // prefilled, exactly as the old per-row button did, then release the request
  // so re-opening it later fires again.
  useEffect(() => {
    if (!handoverFor) return;
    const s = sessById[handoverFor];
    onHandoverHandled();
    if (s) openHandover(s);
  }, [handoverFor]);

  const clearDrag = () => { setDragRef(null); setDrop(null); onDragState?.(null); };
  // Archived sessions vanish from the tree unless the legend checkbox is on.
  const isHidden = (id: string) => !showArchived && archived.has(id);
  const bump = (id: string, d: number) => setCart((c) => ({ ...c, [id]: Math.max(0, (c[id] || 0) + d) }));
  const finishPanel = (keepQuickTarget: boolean) => {
    if (panel === 'quick') {
      const sessionId = quickSessionIdRef.current;
      const preparing = quickPrepareRef.current;
      const attachments = quickImagesRef.current;
      quickGenerationRef.current += 1;
      if (keepQuickTarget) revokePendingAttachments(attachments);
      else abandonQuickTarget(sessionId, preparing, attachments);
      quickImagesRef.current = [];
      setQuickImages([]);
      quickPrepareRef.current = null;
      rememberQuickSession(null);
      setQuickSending(false);
      setQuickDrop(false);
    }
    setPanel('none'); setCreateTarget(null);
  };
  const closePanel = () => finishPanel(false);
  const completePanel = () => finishPanel(true);
  useEffect(() => {
    if (panel === 'none') return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !quickSending) closePanel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel, quickSending]);
  const openCreate = (target: string | null = null) => {
    setCreateTarget(target);
    setPanel('create');
  };
  // Quickstart: one harness pick + one prompt, agent launches in workspace/.
  // Every agent harness is shown; ones not installed here are greyed out.
  // Row one is the agents you reach for; row two is everything else you can
  // make from here. Shell and Files used to be buttons of their own below the
  // tree — they are session types like any other, so they belong in the picker
  // rather than in a second place that does the same job.
  // A deprecated CLI is never offered for a new session; its existing ones
  // stay in the tree with a notice (DeprecatedNotice).
  const quickable = creatable(clis).filter((c) => c.id !== 'shell' && !isPassive(c.id) && !isRemote(c.id));
  const remoteCli = clis.find((c) => isRemote(c.id)) || null;
  const shellCli = clis.find((c) => c.id === 'shell') || null;
  const filesCli = clis.find((c) => c.id === 'files') || null;

  // The picker is a row of logos, and a logo does not say what it is. Each button
  // carries a sentence on hover: who makes it, or what the type does. Keyed by id
  // with a fallback, so a harness added to the server without a line here still
  // gets a usable tooltip rather than an empty one.
  const blurbs: Record<string, string> = {
    claude: "Anthropic's coding agent",
    codex: "OpenAI's coding agent",
    antigravity: "Google's coding agent, for Gemini 4 Argon",
    pi: 'minimal open-source agent with Hugging Face and other providers',
    opencode: 'open-source agent, your choice of model',
    hermes: "Nous Research's agent",
    openclaw: 'open-source Claude Code fork',
    qwen: "Alibaba's coding agent",
    remote: 'an agent running on another machine',
    // no em-dash in a blurb: the tooltip already joins label and blurb with one
    shell: 'a plain terminal, no agent',
    files: 'browse the workspace files',
  };
  const cliTitle = (c: { id: string; label: string; available?: boolean; version?: string | null }) => {
    const what = blurbs[c.id] ? ` — ${blurbs[c.id]}` : '';
    if (c.available === false) return `${c.label}${what} (not installed)`;
    return `${c.label}${what}`;
  };

  // What each type can actually use. A field that makes no sense for the type
  // is disabled with the reason in its own placeholder rather than hidden, so
  // the panel keeps its shape as you click along the row.
  const rules = (cli: string | null, mode: 'agent' | 'group') => {
    if (mode === 'group') return { prompt: null, folder: 'ok', attach: null, promptLabel: '' };
    if (cli === 'files') {
      return {
        prompt: 'a file browser takes no prompt',
        folder: 'browses the whole workspace',
        attach: 'attachments go to agents',
        promptLabel: '',
      };
    }
    if (cli === 'shell') {
      return { prompt: null, folder: 'ok', attach: 'attachments go to agents', promptLabel: 'first command…' };
    }
    if (cli && isRemote(cli)) {
      return { prompt: null, folder: 'the remote agent brings its own', attach: 'attachments go to local agents', promptLabel: 'first message…' };
    }
    return { prompt: null, folder: 'ok', attach: null, promptLabel: '' };
  };
  const rule = rules(quickCli, quickMode);

  // The name the server WOULD choose, shown in the field so the panel says what
  // is about to happen instead of showing an empty box. It is a display value:
  // `quickName` stays empty until the operator types, and an untouched (or
  // cleared) field still sends nothing, so the server names the session at
  // creation time and two quick creations cannot collide on one prefill.
  const [nameHint, setNameHint] = useState('');
  useEffect(() => {
    const target = quickMode === 'group' ? null : quickCli;
    if (!target) { setNameHint(''); return undefined; }
    let alive = true;
    api.nextName(target).then((r) => { if (alive) setNameHint(r.name); }).catch(() => { if (alive) setNameHint(''); });
    return () => { alive = false; };
    // tree.sessions: after a create the next name moves on, so re-ask.
  }, [quickCli, quickMode, tree.sessions.length]);
  const openQuick = () => {
    quickGenerationRef.current += 1;
    setQuickError(null);
    setQuickName('');
    quickPrepareRef.current = null;
    rememberQuickSession(null);
    setQuickCli((q) => q ?? (quickable.find((c) => c.available && c.ready)?.id || quickable.find((c) => c.available)?.id || null));
    setQuickMode('agent');
    setQuickBoardIds(defaultBoardIds());
    setQuickLoc(defaultPath || '.');
    setGroupLoc(defaultPath || '.');
    setPanel('quick');
  };
  const openHandover = async (s: Session) => {
    try {
      setQuickError(null);
      const loc = await onTraceHandover(s.id);
      const selected = quickable.find((c) => c.available && c.ready)
        || quickable.find((c) => c.available);
      setQuickCli(selected?.id || null);
      setQuickMode('agent');
      setQuickName('');
      setQuickLoc(defaultPath || '.');
      setQuickPrompt(`In this session we will continue from the session traces at ${loc.path}${loc.sessionId ? ` (session ${loc.sessionId})` : ''}`);
      setPanel('quick');
    } catch (e) {
      setQuickError(e instanceof Error ? e.message : 'could not resolve that trace');
      setQuickMode('agent');
      setPanel('quick');
    }
  };
  const submitQuick = async () => {
    const p = quickPrompt.trim();
    if (!quickCli || quickSending) return;
    if (quickImagesRef.current.some((image) => !image.attachment)) return;
    // A remote agent names itself like any other agent when unnamed
    // (remote-agent-1, -2, …); its "location" is always its own message folder,
    // never the picker's.
    if (isRemote(quickCli)) {
      setQuickSending(true);
      setQuickError(null);
      try {
        await onQuickStart(quickCli, p, quickName.trim(), '.', undefined, undefined, buildBoardChoice());
        setQuickPrompt(''); setQuickName(''); setQuickBoardIds(defaultBoardIds()); completePanel();
      } catch (error) {
        setQuickError(error instanceof Error ? error.message : 'could not create the remote agent');
      } finally { setQuickSending(false); }
      return;
    }
    setQuickSending(true);
    setQuickError(null);
    try {
      const isBoardLinkable = quickCli !== 'shell' && !isPassive(quickCli);
      const boardChoice = isBoardLinkable ? buildBoardChoice() : undefined;
      await onQuickStart(
        quickCli, p, quickName.trim(), quickLoc,
        quickSessionId || quickImages.length ? {
          sessionId: quickSessionId,
          attachments: quickImages,
          onSessionCreated: rememberQuickSession,
        } : undefined,
        quickLaunch,
        boardChoice,
      );
      setQuickPrompt('');
      setQuickName('');
      setQuickBoardIds(defaultBoardIds());
      completePanel();
    } catch (error) {
      setQuickError(error instanceof Error ? error.message : 'could not quickstart the agent');
    } finally { setQuickSending(false); }
  };
  const submitGroup = async () => {
    if (quickSending) return;
    const items = Object.entries(cart).filter(([, n]) => n > 0).map(([cli, count]) => ({ cli, count }));
    setQuickSending(true); setQuickError(null);
    try {
      await onNewGroup(groupName.trim() || 'Group', items, groupLoc, buildBoardChoice());
      setGroupName(''); setCart({}); setQuickBoardIds(defaultBoardIds()); closePanel();
    } catch (error) {
      setQuickError(error instanceof Error ? error.message : 'Could not create the group.');
    } finally { setQuickSending(false); }
  };
  const startEdit = (ref: string, name: string) => { setEditRef(ref); setEditName(name); };
  const commitEdit = () => {
    if (editRef) {
      const id = editRef.slice(2);
      if (editRef.startsWith('g:')) onRenameGroup(id, editName);
      else onRenameSession(id, editName);
    }
    setEditRef(null);
  };

  const zoneFor = (ref: string, kind: Kind, nested: boolean, rect: DOMRect, clientY: number): Zone | null =>
    dropZone({
      dragRef, ref, kind, nested, box: rect, clientY,
      isMember: kind === 'group' && !!dragRef && groupById[ref.slice(2)]?.sessionIds.includes(dragRef.slice(2)),
    });

  // A grouped session reads as unpinned whatever its record says, because the
  // rule is that it cannot be pinned. That is what stops a stray `pinnedAt` —
  // written before it joined a group, or by a path that did not clear it — from
  // reappearing the moment the row is dragged back out.
  const isPinnedRef = (ref: string) => (ref.startsWith('g:')
    ? !!groupById[ref.slice(2)]?.pinnedAt
    : canPin(ref, tree.groups) && !!sessById[ref.slice(2)]?.pinnedAt);

  // Dragging and pinning are two ways of saying where something goes, so they
  // must not be able to contradict each other. The rule they follow is
  // pinAfterDrop (lib/pinned.ts); this applies its answer.
  const carryPin = (target: { ref?: string; landsInGroup?: boolean }) => {
    if (!dragRef) return;
    const want = pinAfterDrop(dragRef, target, isPinnedRef);
    if (want === null) return;
    const id = dragRef.slice(2);
    if (dragRef.startsWith('g:')) onPinGroup(id, want);
    else onPinSession(id, want);
  };

  const applyDrop = (ref: string, kind: Kind, zone: Zone) => {
    const id = ref.slice(2);
    if (zone === 'on') {
      // Into a group, or paired with a session into a new one. Either way it
      // ends up grouped, where a pin cannot exist, so the pin it arrived with
      // goes — otherwise it would sit there invisibly and come back the moment
      // the row was dragged out again.
      carryPin({ landsInGroup: true });
      if (kind === 'group') onMove(dragRef!, { kind: 'into', groupId: id });
      else onMove(dragRef!, { kind: 'pair', sessionId: id });
    } else {
      carryPin({ ref });
      onMove(dragRef!, { kind: zone, ref });
    }
    clearDrag();
  };

  // The tree's own background — the margins between frames, and the empty space
  // below the list. Without this there is no way to pull an agent out of a group
  // once every agent is in one: the top level would have no row left to aim at.
  const treeAnchor = (el: HTMLElement, clientY: number) => backgroundAnchor(
    Array.from(el.querySelectorAll<HTMLElement>(':scope > [data-ref]')).map((k) => ({ ref: k.dataset.ref!, box: k.getBoundingClientRect() })),
    dragRef,
    clientY,
  );
  const treeDnd = {
    onDragEnd: clearDrag,
    onDragLeave: (e: React.DragEvent) => { if (e.currentTarget === e.target) setDrop(null); },
    onDragOver: (e: React.DragEvent) => {
      // Only the background: anything over a row or a frame is theirs to answer.
      if (!dragRef || !isBackgroundTarget(e.target as HTMLElement, e.currentTarget)) return;
      const a = treeAnchor(e.currentTarget as HTMLElement, e.clientY);
      if (!a) return;
      e.preventDefault();
      setDrop(a);
    },
    onDrop: (e: React.DragEvent) => {
      if (!dragRef || !isBackgroundTarget(e.target as HTMLElement, e.currentTarget)) return;
      const a = treeAnchor(e.currentTarget as HTMLElement, e.clientY);
      if (!a) { clearDrag(); return; }
      e.preventDefault();
      carryPin({ ref: a.ref });
      onMove(dragRef, { kind: a.zone, ref: a.ref });
      clearDrag();
    },
  };

  // shared drag-and-drop wiring for any row or group frame
  const dndProps = (ref: string, kind: Kind, nested: boolean) => ({
    draggable: editRef !== ref,
    onDragStart: (e: React.DragEvent) => { e.dataTransfer.setData('text/plain', ref); e.dataTransfer.effectAllowed = 'move'; setDragRef(ref); onDragState?.(ref); },
    onDragEnd: clearDrag,
    onDragOver: (e: React.DragEvent) => {
      const zone = zoneFor(ref, kind, nested, e.currentTarget.getBoundingClientRect(), e.clientY);
      if (!zone) return; // let it bubble — an enclosing frame may still take it
      e.preventDefault(); e.stopPropagation();
      setDrop({ ref, zone });
    },
    onDrop: (e: React.DragEvent) => {
      const zone = zoneFor(ref, kind, nested, e.currentTarget.getBoundingClientRect(), e.clientY);
      if (!zone) return;
      e.preventDefault(); e.stopPropagation();
      applyDrop(ref, kind, zone);
    },
    className: drop && drop.ref === ref ? ` drop-${drop.zone}` : '',
  });

  const SessionRow = (s: Session, groupId?: string) => {
    const ref = `s:${s.id}`;
    const nested = !!groupId;
    const dnd = dndProps(ref, 'session', nested);
    const editing = editRef === ref;
    // nested agents are highlighted as a whole group (see GroupBlock); loose ones individually
    const active = !nested && activeRef === ref;
    const mark = rowMark(s, !!unread?.has(s.id), !!settling?.has(s.id));
    const attention = mark === 'blocked' || mark === 'unread';
    return (
      <div
        key={s.id}
        data-ref={ref}
        className={`row session${active ? ' active' : ''}${nested ? ' nested' : ''}${archived.has(s.id) ? ' archived' : ''}${mark === 'off' ? ' off' : ''}${attention ? ' attention' : ''}${dragRef === ref ? ' dragging' : ''}${dnd.className}`}
        draggable={dnd.draggable}
        onDragStart={dnd.onDragStart} onDragEnd={dnd.onDragEnd} onDragOver={dnd.onDragOver} onDrop={dnd.onDrop}
        onClick={() => onOpenSession(s.id, groupId)}
        onDoubleClick={(e) => { e.stopPropagation(); startEdit(ref, s.name); }}
        title={[s.name, s.path, deliveryTitle(s)].filter(Boolean).join(' · ')}
      >
        {/* State rides the CLI tile itself, and only draws when the agent is
            busy or wants the operator (lib/rowMark.ts). For a remote agent
            "not running" means not connected. */}
        <StateLogo cli={s.cli} state={mark} size={12} tint={colorOf[s.cli]} />
        {editing ? (
          <input
            autoFocus className="rename" value={editName}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setEditName(e.target.value)}
            onBlur={commitEdit}
            onKeyDown={(e) => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') setEditRef(null); }}
          />
        ) : (
          <span className="name">{s.name}</span>
        )}
        <DeprecatedNotice note={noticeOf(s.cli)?.note} label={noticeOf(s.cli)?.label} />
        <span className="age">{fmtAgo(ages?.[s.id])}</span>
        {/* One button on a live row, and it files the agent away. Start was the
            row's own onClick spelled twice; stop went because an idle CLI costs
            nothing and a runaway one is interrupted in its pane, where Ctrl-C
            has the CLI's own semantics. A remote agent keeps its connection
            pair: that is a line to another machine, not a local process. */}
        <span className="row-actions">
          {isRemote(s.cli) && (
            s.remote?.paused
              ? <button className="mini-btn" title="Reconnect" onClick={(e) => { e.stopPropagation(); onSetRemotePaused(s.id, false); }}><PlayGlyph /></button>
              : <button className="mini-btn" title="Disconnect" onClick={(e) => { e.stopPropagation(); onSetRemotePaused(s.id, true); }}><StopGlyph /></button>
          )}
          {/* Pin first, archive last: the reversible everyday control comes
              before the one that files the agent away, which keeps its place at
              the end of the row. Hover-only on a pointer and always visible on
              touch — the stylesheet already makes that swap for this whole
              strip, which is the only reason a phone can reach any of it.

              Two rows have no pin at all rather than a disabled one. An
              archived row, because pinning is about the working list and
              archiving cleared it anyway. And a row inside a group, because
              pinning a group is a group-level action and those live on the
              group's header — the same place as rename, hide-from-overview and
              delete-group, none of which appear on a member either. A disabled
              pin on every member would repeat what the header's one pin already
              says, four times, and argue back when clicked. */}
          {!archived.has(s.id) && canPin(ref, tree.groups) && (
            <button
              className={`mini-btn${s.pinnedAt ? ' on' : ''}`}
              title={s.pinnedAt ? 'Unpin — let it fall back into the list' : 'Pin — keep it at the top, and out of the idle window'}
              aria-label={s.pinnedAt ? 'Unpin' : 'Pin'}
              onClick={(e) => { e.stopPropagation(); onPinSession(s.id, !s.pinnedAt); }}
            ><PinGlyph off={!!s.pinnedAt} /></button>
          )}
          {showArchived && archived.has(s.id) ? (
            // The archived view, where the two roads show themselves. A session
            // the operator retired can come back or be removed; one that is
            // merely quiet has not been decided about, so it is offered the
            // decision rather than the delete.
            //
            // Deleting is the one irreversible thing here, so it does NOT reuse
            // the `×` that means archive on the row above — a reversible action
            // and a permanent one must not share a mark. It is the same trash
            // the Files pane and the skills editor use, so destructive looks the
            // same wherever it appears. Restore is an arrow back up into the
            // list rather than a ▷, which on this very row already means
            // "reconnect" for a remote agent — and which would in any case
            // promise a start that unarchiving deliberately does not do.
            retired.has(s.id) ? (
              <>
                <button className="mini-btn" title="Restore to the working list" aria-label="Restore"
                  onClick={(e) => { e.stopPropagation(); onUnarchiveSession(s.id); }}><UpGlyph /></button>
                {!s.codexShared && !s.codexSharedOnly && <button className="mini-btn danger-hover" title="Delete — the folder on disk is kept" aria-label="Delete"
                  onClick={(e) => { e.stopPropagation(); onDeleteSession(s.id); }}><TrashGlyph /></button>}
              </>
            ) : (
              <button className="mini-btn" title={s.codexShared || s.codexSharedOnly ? "Archive in AM — work continues in Codex" : "Quiet for a while. Archive it to stop it and be able to delete it."} aria-label="Archive"
                onClick={(e) => { e.stopPropagation(); onArchiveSession(s.id); }}><CloseGlyph /></button>
            )
          ) : (
            <button className="mini-btn" title={s.codexShared || s.codexSharedOnly ? "Archive in AM — work continues in Codex" : "Archive — stops the agent and files it away"} aria-label="Archive"
              onClick={(e) => { e.stopPropagation(); onArchiveSession(s.id); }}><CloseGlyph /></button>
          )}
        </span>
      </div>
    );
  };

  const GroupBlock = (g: Group) => {
    const ref = `g:${g.id}`;
    // The whole frame takes drops — its edges place a neighbour, its middle
    // takes an agent in. The name chip is only ~17px tall and no wider than the
    // name, far too small to be the group's only target.
    const dnd = dndProps(ref, 'group', false);
    const open = !collapsed.has(g.id);
    const editing = editRef === ref;
    const at = drop && drop.ref === ref ? drop.zone : null;
    // The chip rides *above* the frame, so it can't share the frame's geometry:
    // it simply reads as the group itself. An agent dropped on the name goes in;
    // a group dropped on it lands above.
    const headZone = (): Zone | null => {
      if (!dragRef || dragRef === ref) return null;
      if (dragRef.startsWith('g:')) return 'before';
      return g.sessionIds.includes(dragRef.slice(2)) ? null : 'on';
    };
    return (
      <div
        key={g.id}
        data-ref={ref}
        className={`group${activeRef === ref ? ' active' : ''}${!open ? ' closed' : ''}${at ? ` drop-${at === 'on' ? 'into' : at}` : ''}`}
        onDragOver={dnd.onDragOver} onDrop={dnd.onDrop} onDragEnd={dnd.onDragEnd}
      >
        {/* the group's name rides its frame — still the drag handle / click target */}
        <div
          className={`row group-head${dragRef === ref ? ' dragging' : ''}`}
          draggable={dnd.draggable}
          onDragStart={dnd.onDragStart} onDragEnd={dnd.onDragEnd}
          onDragOver={(e) => { const z = headZone(); if (!z) return; e.preventDefault(); e.stopPropagation(); setDrop({ ref, zone: z }); }}
          onDrop={(e) => { const z = headZone(); if (!z) return; e.preventDefault(); e.stopPropagation(); applyDrop(ref, 'group', z); }}
          onClick={() => onActivate(ref)}
          onDoubleClick={(e) => { e.stopPropagation(); startEdit(ref, g.name); }}
        >
          <button className="caret" onClick={(e) => { e.stopPropagation(); setCollapsed((c) => { const n = new Set(c); n.has(g.id) ? n.delete(g.id) : n.add(g.id); return n; }); }}>{open ? '▾' : '▸'}</button>
          {editing ? (
            <input
              autoFocus className="rename" value={editName}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={commitEdit}
              onKeyDown={(e) => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') setEditRef(null); }}
            />
          ) : (
            <>
              <span className="name">{g.name}</span>
              {!open && <span className="count">{g.sessionIds.length}</span>}
              {/* Hidden from the OVERVIEW, not from here: the sidebar row is
                  both where you hide a group and how you get back to it. */}
              {overviewHidden.has(ref) && <span className="ov-hidden-tag mono" title="Hidden from the overview">hidden</span>}
              <span className="row-actions">
                <button
                  className={`mini-btn${g.pinnedAt ? ' on' : ''}`}
                  title={g.pinnedAt ? 'Unpin the group' : 'Pin the group — it stays at the top and its agents stop ageing out'}
                  aria-label={g.pinnedAt ? 'Unpin group' : 'Pin group'}
                  onClick={(e) => { e.stopPropagation(); onPinGroup(g.id, !g.pinnedAt); }}
                ><PinGlyph off={!!g.pinnedAt} /></button>
                <button className="mini-btn" title={overviewHidden.has(ref) ? 'Show in the overview' : 'Hide from the overview'}
                  onClick={(e) => { e.stopPropagation(); onToggleOverviewHidden(ref, !overviewHidden.has(ref)); }}>
                  {overviewHidden.has(ref) ? <EyeOffGlyph /> : <EyeGlyph />}
                </button>
                <button className="mini-btn" title="Rename" onClick={(e) => { e.stopPropagation(); startEdit(ref, g.name); }}><PencilGlyph /></button>
                <button className="mini-btn" title="Delete group" onClick={(e) => { e.stopPropagation(); onDeleteGroup(g.id); }}><CloseGlyph /></button>
              </span>
            </>
          )}
        </div>
        <button className="g-add" title={`New agent in ${g.name}`} onClick={(e) => { e.stopPropagation(); openCreate(g.id); }}><PlusGlyph /></button>
        {open && g.sessionIds.map((sid) => sessById[sid]).filter(Boolean).filter((s) => !isHidden((s as Session).id)).map((s) => SessionRow(s as Session, g.id))}
        {open && g.sessionIds.length === 0 && <div className="empty-hint nested">Drag agents here</div>}
      </div>
    );
  };

  const renderRef = (ref: string) => {
    if (ref.startsWith('s:')) {
      const s = sessById[ref.slice(2)];
      return s && !isHidden(s.id) ? SessionRow(s) : null;
    }
    const g = groupById[ref.slice(2)];
    if (!g) return null;
    // A group whose AGENTS are all archived disappears with them — a leftover
    // shell/file viewer alone doesn't keep it on screen. Groups with no agent
    // members at all (pure utility) stay.
    const members = g.sessionIds.map((sid) => sessById[sid]).filter(Boolean) as Session[];
    const agents = members.filter((s) => s.cli !== 'shell' && !isPassive(s.cli));
    const anyVisible = agents.length === 0 || agents.some((s) => !isHidden(s.id));
    return anyVisible ? GroupBlock(g) : null;
  };

  // Clean labeled tile for every agent harness in the centered modal.
  const quickCliButton = (c: typeof quickable[number]) => (
    <button
      type="button"
      key={c.id}
      className={`quick-cli quick-cli-labeled${quickMode === 'agent' && quickCli === c.id ? ' on' : ''}${c.available ? '' : ' off'}`}
      title={cliTitle(c)}
      disabled={!c.available || quickSending || quickImages.length > 0}
      style={quickMode === 'agent' && quickCli === c.id ? { borderColor: c.color } : undefined}
      onClick={() => { setQuickMode('agent'); if (quickCli !== c.id) resetQuickTarget(); setQuickCli(c.id); }}
    >
      <Logo cli={c.id} size={14} />
      <span className="quick-cli-lbl">{c.label}</span>
    </button>
  );

  const renderBoardsStrip = () => {
    if (selectableBoards.length === 0) return null;
    return (
      <div className="am-modal-boards-strip">
        <span className="w-label">Boards</span>
        <div className="am-modal-boards-checks">
          {selectableBoards.map((b) => (
            <label key={b.id} className="am-drawer-check">
              <input
                type="checkbox"
                disabled={quickSending || quickImages.length > 0}
                checked={quickBoardIds.has(b.id)}
                onChange={() => toggleQuickBoard(b.id)}
              />
              <span>{b.name}</span>
            </label>
          ))}
        </div>
        {isRemote(quickCli) && (
          <p className="am-modal-boards-note">
            A remote agent can only answer the board messages it is sent. For full board access
            (history, files, reactions, new posts), give it its own board invite.
          </p>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar">
      {/* With the preview row after it, the divider moves below that row (CSS :has). */}
      <div className={`brand${unifiedBar ? ' brand-slim' : ''}`}>
        {unifiedBar ? <span className="brand-label">Agents</span> : (
        <div className="logo">
          <AmMark className="am-mark" />
          <h1>Agent Manager</h1>
        </div>
        )}
        <div className="brand-actions">
          <button
            className={`icon-btn add-btn bolt-btn${panel === 'quick' ? ' on' : ''}`}
            onClick={() => (panel === 'quick' ? closePanel() : openQuick())}
            title="New agent or group"
          ><PlusGlyph /></button>
          {!unifiedBar && <button className="icon-btn" onClick={onOpenSettings} title="Settings"><SlidersGlyph /></button>}
          {!unifiedBar && <button className="icon-btn" onClick={onToggleTheme} title="Toggle light / dark">{theme === 'dark' ? <MoonGlyph /> : <SunGlyph />}</button>}
          {onOpenBoards && !unifiedBar && (
            <button
              className="icon-btn board-switch-btn"
              onClick={onOpenBoards}
              title={boardUnread > 0 ? `Switch to Msgboard (${boardUnread} unread)` : 'Switch to Msgboard'}
              aria-label={boardUnread > 0 ? `Switch to Msgboard (${boardUnread} unread)` : 'Switch to Msgboard'}
            >
              <BoardGlyph />
              {boardUnread > 0 && <span className="brand-badge" aria-hidden="true">{boardUnread > 99 ? '99+' : boardUnread}</span>}
            </button>
          )}
        </div>
      </div>
      {previewBar}

      {panel === 'quick' && createPortal(
        <div
          className="welcome-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={quickMode === 'group' ? 'New group' : 'New agent'}
          onClick={(e) => { if (e.target === e.currentTarget && !quickSending) closePanel(); }}
        >
          <div className="welcome-card am-create-modal">
            <div className="am-create-head">
              <h2>{quickMode === 'group' ? 'New group' : 'New agent'}</h2>
              <button className="icon-btn" onClick={closePanel} disabled={quickSending} aria-label="Close" title="Close"><CloseGlyph /></button>
            </div>
            <div className="am-create-body">
              <div
                className={`widget quick${quickDrop ? ' image-drop' : ''}`}
                onDragEnter={(event) => {
                  if (!quickSending && quickMode === 'agent' && quickCli && !isRemote(quickCli) && transferMayContainFile(event.dataTransfer)) {
                    event.preventDefault(); setQuickDrop(true);
                  }
                }}
                onDragOver={(event) => {
                  if (!quickSending && quickMode === 'agent' && quickCli && !isRemote(quickCli) && transferMayContainFile(event.dataTransfer)) {
                    event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
                  }
                }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setQuickDrop(false); }}
                onDrop={(event) => {
                  if (quickSending || quickMode !== 'agent' || !quickCli || isRemote(quickCli) || !transferMayContainFile(event.dataTransfer)) return;
                  event.preventDefault(); event.stopPropagation(); setQuickDrop(false);
                  addQuickImages(filesFromTransfer(event.dataTransfer));
                }}
              >
                <div className="am-quick-picker">
                  <div className="am-quick-grid-3">
                    {quickable.map(quickCliButton)}
                  </div>
                  <div className="am-quick-other-row">
                    <button
                      type="button"
                      className={`quick-cli quick-cli-labeled quick-grp${quickMode === 'group' ? ' on' : ''}`}
                      title="Group — several agents created together, sharing a folder"
                      disabled={quickSending || quickImages.length > 0}
                      onClick={() => { resetQuickTarget(); setQuickMode('group'); }}
                    >
                      <span className="grp-mini">
                        <Logo cli="claude" size={8} />
                        <Logo cli="codex" size={8} />
                        <Logo cli="hermes" size={8} />
                        <Logo cli="openclaw" size={8} />
                      </span>
                      <span className="quick-cli-lbl">Group</span>
                    </button>
                    {remoteCli && (
                      <button
                        type="button"
                        className={`quick-cli quick-cli-labeled${quickMode === 'agent' && quickCli === 'remote' ? ' on' : ''}`}
                        title={cliTitle(remoteCli)}
                        disabled={quickSending || quickImages.length > 0}
                        style={quickMode === 'agent' && quickCli === 'remote' ? { borderColor: remoteCli.color } : undefined}
                        onClick={() => {
                          resetQuickTarget(); setQuickMode('agent'); setQuickCli('remote'); setQuickError(null);
                        }}
                      >
                        <Logo cli="remote" size={14} />
                        <span className="quick-cli-lbl">Remote</span>
                      </button>
                    )}
                    {[shellCli, filesCli].filter(Boolean).map((c) => (
                      <button
                        type="button"
                        key={c!.id}
                        className={`quick-cli quick-cli-labeled${quickMode === 'agent' && quickCli === c!.id ? ' on' : ''}${c!.available ? '' : ' off'}`}
                        title={cliTitle(c!)}
                        disabled={!c!.available || quickSending || quickImages.length > 0}
                        style={quickMode === 'agent' && quickCli === c!.id ? { borderColor: c!.color } : undefined}
                        onClick={() => { setQuickMode('agent'); if (quickCli !== c!.id) resetQuickTarget(); setQuickCli(c!.id); }}
                      >
                        <Logo cli={c!.id} size={14} />
                        <span className="quick-cli-lbl">{c!.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {quickMode === 'agent' ? (
                  <>
                    {quickError && <div className="open-trace-err" role="alert">{quickError}</div>}
                    {quickError && quickSessionId && (
                      <div className="quick-recovery mono">
                        The agent was created. Retry will reuse it; delete it from the agent row if you want to start over.
                      </div>
                    )}
                    {!quickError && quickSessionId && quickImages.length > 0 && (
                      <div className="quick-recovery mono">
                        {quickImages.every((image) => !!image.attachment)
                          ? 'Files are uploaded to this stopped agent; launch will reuse them.'
                          : quickImages.some((image) => image.status === 'error')
                            ? 'A file needs attention before this stopped agent can launch.'
                            : 'Files are uploading to this stopped agent now; launch waits until they are ready.'}
                      </div>
                    )}
                    <input
                      className="quick-name"
                      placeholder={nameHint || 'Name'}
                      title={nameHint ? `Leave it as it is and the agent is named ${nameHint}` : undefined}
                      value={quickName}
                      disabled={quickSending || quickImages.length > 0}
                      onChange={(e) => { resetQuickTarget(); setQuickName(e.target.value); }}
                      onKeyDown={(e) => { if (e.key === 'Enter') submitQuick(); if (e.key === 'Escape') closePanel(); }}
                    />
                    <FolderPicker
                      disabled={quickSending || quickImages.length > 0 || rule.folder !== 'ok'}
                      placeholder={rule.folder !== 'ok' ? rule.folder : undefined}
                      value={quickLoc}
                      onChange={(value) => { resetQuickTarget(); setQuickLoc(value); }}
                    />
                    {/* Like the name and folder: a change starts a fresh target, so a
                        session prepared for attachments is not reused with the old choice. */}
                    <LaunchField
                      cli={quickCli ? clis.find((c) => c.id === quickCli) : undefined}
                      value={quickLaunch}
                      onChange={(next) => { resetQuickTarget(); setQuickLaunch(next); }}
                      disabled={quickSending}
                    />
                    <textarea
                      autoFocus
                      rows={2}
                      className="quick-prompt"
                      placeholder={rule.prompt
                        || rule.promptLabel
                        || (quickCli ? `prompt for ${clis.find((c) => c.id === quickCli)?.label ?? quickCli}…` : 'prompt…')}
                      title={rule.prompt || undefined}
                      value={rule.prompt ? '' : quickPrompt}
                      disabled={quickSending || !!rule.prompt}
                      onPaste={(event) => {
                        if (quickSending || !quickCli || rule.attach) return;
                        const files = filesFromTransfer(event.clipboardData);
                        if (!files.length) return;
                        event.preventDefault(); addQuickImages(files);
                      }}
                      onChange={(e) => { setQuickPrompt(e.target.value); e.currentTarget.style.height = 'auto'; e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`; }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitQuick(); }
                        if (e.key === 'Escape') closePanel();
                      }}
                    />
                    <Attachments
                      attachments={quickImages}
                      disabled={quickSending || !quickCli || !!rule.attach}
                      showPicker={false}
                      onFiles={addQuickImages}
                      onRemove={removeQuickImage}
                      onRetry={retryQuickImage}
                    />
                    {quickCli && quickCli !== 'shell' && !isPassive(quickCli) && renderBoardsStrip()}
                    <div className="widget-actions">
                      <button className="btn-primary" onClick={submitQuick} disabled={quickSending || quickFilesBlocked}>{quickSending ? 'Starting…' : `Create${quickPrompt.trim() || quickImages.length ? ' & send' : ''}`}</button>
                      <button className="btn-ghost" onClick={closePanel} disabled={quickSending}>Cancel</button>
                    </div>
                  </>
                ) : (
                  <>
                    <input autoFocus className="quick-name" placeholder="Group name" value={groupName}
                      onChange={(e) => setGroupName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') submitGroup(); if (e.key === 'Escape') closePanel(); }} />
                    <FolderPicker value={groupLoc} onChange={setGroupLoc} />
                    <div className="cart">
                      {/* every agent harness is offered; uninstalled ones are inert */}
                      {/* Shell and Files stay on offer — a group may legitimately want
                          one. Trace does not: a trace pane with no source shows nothing,
                          so it's only ever created from a session's Trace button. */}
                      {creatable(clis).filter((c) => (c.available || (c.id !== 'shell' && c.id !== 'files')) && c.id !== 'trace').map((c) => {
                        const n = cart[c.id] || 0;
                        return (
                          <div key={c.id} className={`cart-row${n > 0 ? ' has' : ''}${c.available ? '' : ' off'}`} title={c.available ? c.label : `${c.label} (not installed)`}>
                            <div className="stepper">
                              <button onClick={() => bump(c.id, -1)} disabled={n === 0} aria-label="Fewer">−</button>
                              <span className="stepper-n">{n}</span>
                              <button onClick={() => bump(c.id, 1)} disabled={!c.available} aria-label="More">+</button>
                            </div>
                            <Logo cli={c.id} size={13} />
                            <span className="cart-name">{c.label}</span>
                          </div>
                        );
                      })}
                    </div>
                    {renderBoardsStrip()}
                    <div className="widget-actions">
                      <button className="btn-primary" onClick={submitGroup} disabled={quickSending}>{quickSending ? 'Creating…' : 'Create group'}</button>
                      <button className="btn-ghost" onClick={() => { setCart({}); closePanel(); }} disabled={quickSending}>Cancel</button>
                    </div>
                    {quickError && <div className="open-trace-err" role="alert">{quickError}</div>}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* contextual creation into a specific group (a group row's + button) */}
      {panel === 'create' && (() => {
        const tg = createTarget ? groupById[createTarget] : undefined;
        const targetPath = tg
          ? (tg.path !== undefined
            ? (tg.path || '.')
            : (tg.sessionIds.map((id) => sessById[id]).find((s) => s && !isPassive(s.cli) && s.path)?.path || defaultPath))
          : defaultPath;
        return createPortal(
          <div
            className="welcome-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={tg ? `New agent in ${tg.name}` : 'New agent'}
            onClick={(e) => { if (e.target === e.currentTarget) closePanel(); }}
          >
            <div className="welcome-card am-create-modal">
              <div className="am-create-head">
                <h2>{tg ? `New agent in ${tg.name}` : 'New agent'}</h2>
                <button className="icon-btn" onClick={closePanel} aria-label="Close" title="Close"><CloseGlyph /></button>
              </div>
              <div className="am-create-body">
                <NewSession
                  key={createTarget || 'loose'}
                  clis={clis}
                  sessions={tree.sessions}
                  defaultPath={targetPath}
                  onCreate={(n, c, p, l) => { onNewSession(n, c, p, createTarget ?? undefined, l); closePanel(); }}
                  onCancel={closePanel}
                />
              </div>
            </div>
          </div>,
          document.body,
        );
      })()}

      {/* Overview: pinned above the tree with the row anatomy (tile · name) so
          it reads as clickable. It used to carry an "N waiting" count in a
          right slot; the rows directly below already show each of those agents
          with state on its tile, so the number was a second, vaguer telling of
          what the list says exactly. */}
      <div className="ov-fixed">
        <div
          className={`row session ov-row${activeRef === 'overview' ? ' active' : ''}`}
          onClick={() => onActivate('overview')}
          title="All agents: digests, states, replies"
        >
          <span className="ov-tile"><GridGlyph /></span>
          <span className="name">overview</span>
        </div>
      </div>

      <div className={`tree${dragRef ? ' dragging' : ''}`} {...treeDnd}>
        {tree.order.length === 0 && (
          <div className="empty-hint">Nothing yet. Add an agent with the + above.<br />Drag an agent onto another to group them.</div>
        )}
        {/* The block only exists when something is in it, so an unpinned
            sidebar has no rule and no empty box to explain. */}
        {blocks.pinned.length > 0 && (
          <div className="pinned-block">{blocks.pinned.map(renderRef)}</div>
        )}
        {blocks.rest.map(renderRef)}
        {archived.size > 0 && (
          // Renders in BOTH states on purpose: this line is the switch now, so
          // one that only appeared while archived were hidden would be a door
          // that locks behind you.
          <button className="arch-note arch-toggle" onClick={onToggleArchived}>
            {showArchived ? 'hide' : 'show'} {archived.size} archived session{archived.size === 1 ? '' : 's'}
          </button>
        )}
      </div>

      {/* Quick-add utilities: created instantly with a default name (double-
          click to rename afterwards). Both open at the workspaces root. */}
      <RowMarkLegend />
    </aside>
  );
}
