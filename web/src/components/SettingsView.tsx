import CodexSharedSessions from './CodexSharedSessions';
import { useContext, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isPassive, isRemote, type BoardInfo, type BoardLink, type Cli, type Session } from '../types';
import type { PendingBoardSignIn } from '../lib/boardLink';
import * as api from '../api';
import { appRootUrl } from '../lib/appUrl';
import { useSaverState } from '../lib/saveQueue';
import {
  configSaver, secretsSaver, saverFor, settingsSlot, subscribeSettings, noteServerRead,
  pendingSettings, overwriteSettings, adoptServerSettings, type Kind,
} from '../lib/settingsSaves';
import { AmMark } from './icons';
import Logo from './Logo';
import DeprecatedNotice, { deprecationNote } from './DeprecatedNotice';
import LazyPanel from './LazyPanel';
import { SettingsIndex, type SettingsPage as Page } from './SettingsShell';

// Each subpage is its own chunk, fetched the first time its tab is opened; the
// shared settings and save logic live in this module. Module-level so the loader cache keys on them.
const loadUsage = () => import('./UsagePanel');
const loadApiLog = () => import('./ApiLog');
const loadSkills = () => import('./SkillsEditor');
const loadCron = () => import('./CronSettings');
const loadBoards = () => import('./BoardsSettings');
const loadPreview = () => import('./DevPreviewPanel');

// 'already the latest' and 'updated' must not read the same: a run where
// nothing moved looking like one where something did is the failure mode this
// reporting exists to avoid.
const CU_TONE: Record<string, string> = {
  updated: ' ok', installed: ' ok', failed: ' bad',
};
const cuLine = (i: api.CliUpdateItem) => {
  switch (i.state) {
    case 'pending': return 'queued…';
    case 'installing': return `installing ${i.npm}…`;
    case 'restarting': return 'restarting its sessions…';
    case 'updated': return `updated v${i.from} → v${i.to}`;
    case 'installed': return `installed v${i.to}`;
    case 'current': return `already the latest${i.to ? ` (v${i.to})` : ''}`;
    default: return `could not install ${i.npm}`;
  }
};

// Saving is silent until it isn't. A failure stays on screen — it does not fade
// the way the tick does — because the change it describes is still only in this
// browser, and the buttons are the ways back: Retry for a write that failed,
// and, when someone else got there first, a choice between their version and
// this one. Nothing here overwrites anything without being clicked.
function SaveFlag({ kind, onAdopt }: { kind: Kind; onAdopt: (value: any) => void }) {
  const state = useSaverState(saverFor(kind));
  const slot = useSettingsSlot(kind);
  if (state.status === 'idle') return null;
  if (state.status === 'error') {
    if (slot.conflict && !slot.readError) {
      return (
        <span className="save-flag save-flag-err">
          changed elsewhere
          <button className="save-retry" onClick={() => { void overwriteSettings(kind); }}
            title="Save my version over the one that is stored">Keep mine</button>
          <button
            className="save-retry"
            onClick={() => { const theirs = adoptServerSettings(kind); if (theirs) onAdopt(theirs); }}
            title="Throw away my change and show what is stored"
          >Use theirs</button>
        </span>
      );
    }
    return (
      <span className="save-flag save-flag-err" title={state.error || undefined}>
        {state.unresolved ? 'not confirmed' : `not saved${state.error ? ` — ${state.error}` : ''}`}
        <button className="save-retry" onClick={() => { void saverFor(kind).retry(); }}>Retry</button>
      </span>
    );
  }
  return <span className="save-flag">{state.status === 'saving' ? 'saving…' : 'saved ✓'}</span>;
}

// The savers outlive this panel, so their bookkeeping is read through a
// subscription rather than held in component state.
function useSettingsSlot(kind: Kind) {
  return useSyncExternalStore(subscribeSettings, () => settingsSlot(kind), () => settingsSlot(kind));
}

// Saving settings and telling the agents about them are two outcomes, and only
// one of them is what "saved ✓" is about.
function DerivedNote({ kind }: { kind: Kind }) {
  const slot = useSettingsSlot(kind);
  const derived = slot.derived;
  if (!derived) return null;
  if (derived.error) {
    return (
      <div className="s-help save-derived" title={derived.error}>
        Saved — but the <span className="mono">environment</span> skill agents read could not be
        updated: {derived.error}
      </div>
    );
  }
  // Rebuilding it takes a moment and normally says nothing. It says something
  // when the moment has passed and it is still going.
  if (derived.pending && slot.derivedSlow) {
    return <div className="s-help">Saved. Still updating the <span className="mono">environment</span> skill agents read…</div>;
  }
  return null;
}

// A settings file that cannot be read is not a settings file that is empty.
// Nothing may be written over it, so the panel says so instead of showing
// defaults that look like the current values.
function ReadErrorNote({ kind }: { kind: Kind }) {
  const slot = useSettingsSlot(kind);
  if (!slot.readError) return null;
  return <div className="s-help save-derived" title={slot.readError}>{slot.readError} — nothing was changed, and saving is refused until it is repaired.</div>;
}


interface Info { dataDir?: string; home?: string; spaceId?: string | null; spaceHost?: string | null; engine?: string; ghostty?: boolean; canRelaunch?: boolean; secrets?: string[]; bucketUnverified?: boolean; devPreview?: api.DevPreviewSummary; }

function urlBase64ToUint8Array(base64: string) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

type PushState = 'checking' | 'unsupported' | 'framed' | 'denied' | 'off' | 'on' | 'busy';

// "Enable notifications" for THIS device: agents can then message the operator
// (only when explicitly asked to — see the environment skill).
export function PushRow() {
  const [state, setState] = useState<PushState>('checking');
  const [note, setNote] = useState('');
  useEffect(() => {
    (async () => {
      // Inside the huggingface.co iframe the browser blocks notification
      // permission + push — only the Space's direct URL works.
      if (window.top !== window.self) return setState('framed');
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return setState('unsupported');
      if (Notification.permission === 'denied') return setState('denied');
      try {
        // `ready` can hang in odd contexts — don't leave the row stuck forever.
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<null>((r) => setTimeout(() => r(null), 4000)),
        ]);
        if (!reg) return setState('unsupported');
        setState((await reg.pushManager.getSubscription()) ? 'on' : 'off');
      } catch { setState('unsupported'); }
    })();
  }, []);

  const enable = async () => {
    setState('busy');
    setNote('');
    try {
      const reg = await navigator.serviceWorker.ready;
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { setState(perm === 'denied' ? 'denied' : 'off'); return; }
      const { publicKey } = await api.getPushKey();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      await api.subscribePush(sub);
      setState('on');
      setNote('This device will receive agent notifications.');
    } catch {
      setState('off');
      setNote('Could not subscribe — on iPhone, add the app to your Home Screen first.');
    }
    setTimeout(() => setNote(''), 6000);
  };

  const disable = async () => {
    setState('busy');
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await api.unsubscribePush(sub.endpoint); await sub.unsubscribe(); }
    } catch { /* ignore */ }
    setState('off');
  };

  const test = async () => {
    setNote('');
    try {
      const r = await api.sendTestNotification();
      setNote(r.sent > 0 ? 'Sent — check your notifications.' : 'No delivery — is this device subscribed?');
    } catch { setNote('Failed to send.'); }
    setTimeout(() => setNote(''), 6000);
  };

  return (
    <>
      <div className="setting-row" id="pref-push" tabIndex={-1}>
        <div>
          <div className="s-label">Push notifications</div>
          <div className="s-help">
            Agents can notify you on request.
            {state === 'off' && ' On iPhone, add this app to your Home Screen first.'}
          </div>
          {note && <div className="s-help" style={{ marginTop: 6 }}>{note}</div>}
        </div>
        {state === 'framed' ? (
          <a className="btn-ghost" href={appRootUrl()} target="_blank" rel="noreferrer">Open directly to enable ↗</a>
        ) : state === 'unsupported' ? (
          <span className="s-muted">not supported here</span>
        ) : state === 'denied' ? (
          <span className="s-muted">blocked in browser settings</span>
        ) : (
          <span className="confirm-del">
            {state === 'on' && <button className="btn-ghost" onClick={test}>Send test</button>}
            <Switch label="Push notifications" on={state === 'on'} disabled={state === 'busy' || state === 'checking'}
              toggle={state === 'on' ? disable : enable} />
          </span>
        )}
      </div>
    </>
  );
}

function Switch({ label, on, disabled, toggle }: {
  label: string; on: boolean; disabled?: boolean; toggle: () => void;
}) {
  return <button className="settings-switch" role="switch" aria-checked={on} aria-label={label}
    disabled={disabled} onClick={toggle} />;
}

type Theme = 'light' | 'dark' | 'system';

function ThemePreview({ dark = false }: { dark?: boolean }) {
  return (
    <span className={`theme-mini${dark ? ' dark' : ''}`}>
      <span className="theme-window">
        <span className="theme-head"><AmMark /><b /><b /><b /></span>
        <span className="theme-list">{[1, 2, 3, 4].map(n => <span key={n}><i /><b /></span>)}</span>
        <span className="theme-lines">
          {[[8, 40], [17, 45, 16], [34, 14], [7, 29], [25, 39]].map((widths, i) => (
            <span key={i}>{widths.map(w => <i key={w} style={{ width: `${w}%` }} />)}</span>
          ))}
        </span>
      </span>
    </span>
  );
}

function Themes({ theme, onTheme }: { theme: Theme; onTheme: (theme: Theme) => void }) {
  return (
    <div className="theme-options" role="group" aria-label="Theme" id="pref-theme" tabIndex={-1}>
      {(['light', 'dark', 'system'] as const).map(t => (
        <button key={t} aria-pressed={theme === t} onClick={() => onTheme(t)}>
          <span className="theme-sample" aria-hidden="true">
            {t !== 'dark' && <ThemePreview />}
            {t !== 'light' && <ThemePreview dark />}
          </span>
          <span className="theme-label">{t[0].toUpperCase() + t.slice(1)}</span>
        </button>
      ))}
    </div>
  );
}

function EnvironmentSkill() {
  const [content, setContent] = useState('');
  const [error, setError] = useState(false);
  return (
    <details className="environment-skill" onToggle={e => {
      if (!e.currentTarget.open) return;
      setContent('');
      setError(false);
      api.getSkill('environment.md').then(skill => setContent(skill.content)).catch(() => setError(true));
    }}>
      <summary>View environment skill</summary>
      {error ? <p role="alert">Could not load the environment skill.</p> : <pre>{content || 'Loading…'}</pre>}
    </details>
  );
}

const isAgent = (c: Cli) => c.id !== 'shell' && !isPassive(c.id) && !isRemote(c.id);

export default function SettingsView({
  page, onClose, theme, onTheme, clis, onClisChanged, info, demoMode, onToggleDemo,
  onOpenSharedTrace, boards = [], boardLinks = [], sessions = [], onBoardsChanged, onSignInBoard, onAuthorizeBoard,
}: {
  page: Page;
  /** Closing from inside a page (a shared trace opened). The shell owns the tabs. */
  onClose: () => void;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  clis: Cli[];
  /** Re-read the CLI catalog: an in-place update changes the versions above. */
  onClisChanged?: () => void;
  info: Info | null;
  /** Pull a session someone shared as a Hub dataset and open it as a trace. */
  onOpenSharedTrace?: (repo: string) => Promise<void>;
  demoMode?: boolean;
  onToggleDemo?: () => void;
  boards?: BoardInfo[];
  boardLinks?: BoardLink[];
  sessions?: Session[];
  onBoardsChanged?: () => void;
  onSignInBoard?: (req: Omit<PendingBoardSignIn, 'seq'>) => void;
  onAuthorizeBoard?: (boardId: string) => void;
}) {
  const [relaunch, setRelaunch] = useState<{ busy?: boolean; msg?: string; confirm?: boolean }>({});
  const [sharedTrace, setSharedTrace] = useState('');
  const [sharedTraceBusy, setSharedTraceBusy] = useState(false);
  const [sharedTraceErr, setSharedTraceErr] = useState<string | null>(null);
  // Failures here are ordinary and specific (no access, not a share, no token),
  // so show what the server said: the fix is usually a different id.
  const openSharedTrace = async () => {
    const repo = sharedTrace.trim();
    if (!repo || !onOpenSharedTrace) return;
    setSharedTraceBusy(true);
    setSharedTraceErr(null);
    try {
      await onOpenSharedTrace(repo);
      setSharedTrace('');
      onClose();
    } catch (e) {
      setSharedTraceErr(e instanceof Error ? e.message : 'could not open that trace');
    } finally {
      setSharedTraceBusy(false);
    }
  };
  const [secretKeys, setSecretKeys] = useState<string[]>([]);
  // Reopening shows the value still owed to the server, not the older one a
  // fresh read would put over it.
  const [notes, setNotes] = useState<Record<string, string>>(() => pendingSettings('secrets') || {});
  // What the server has been asked for, so loading a value doesn't read as an
  // edit of it. Compared as JSON because these are rebuilt objects, not the ones
  // that came back.
  const notesAsked = useRef(JSON.stringify(pendingSettings('secrets') || {}));
  useEffect(() => {
    api.getSecrets().then((d) => {
      setSecretKeys(d.detected);
      noteServerRead('secrets', d);
      const owed = pendingSettings('secrets');
      if (owed) return;                       // an edit of ours is still in flight or failed
      notesAsked.current = JSON.stringify(d.notes || {});
      setNotes(d.notes || {});
    }).catch(() => {});
  }, []);
  // Every change is sent the moment it is made: no debounce to sit out, no blur
  // to remember, nothing left unsaved by closing the panel. While a write is out
  // the newest value waits in one slot and follows it the instant it settles —
  // see saveQueue, which is also what keeps an older answer from speaking for a
  // newer edit.
  useEffect(() => {
    const json = JSON.stringify(notes);
    if (json === notesAsked.current) return;
    notesAsked.current = json;
    void secretsSaver.request(notes);
  }, [notes]);

  // Operator config (artifacts hub, jobs policy): load once, save on every edit.
  const [cfg, setCfg] = useState<api.AmConfig | null>(() => (pendingSettings('config') as api.AmConfig) || null);
  const cfgAsked = useRef<string | null>(cfg ? JSON.stringify(cfg) : null);
  useEffect(() => {
    api.getConfig().then((c) => {
      noteServerRead('config', c);
      const owed = pendingSettings('config') as api.AmConfig | null;
      if (owed) { setCfg(owed); return; }
      cfgAsked.current = JSON.stringify(c);
      setCfg(c);
    }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!cfg) return;
    const json = JSON.stringify(cfg);
    if (json === cfgAsked.current) return;
    cfgAsked.current = json;
    void configSaver.request(cfg);
  }, [cfg]);
  const cfgState = useSaverState(configSaver);
  // A number being typed is not a number yet. The box keeps what was typed —
  // including the empty moment between "1" and "17" — while the setting keeps
  // its last valid value, so an incomplete edit cannot be saved as a reset to 0.
  const [usdDraft, setUsdDraft] = useState<string | null>(null);
  const usdOf = (text: string) => {
    const t = text.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const usdValue = usdDraft === null ? (cfg?.jobs.askAboveUsd ?? 0) : usdOf(usdDraft);
  const usdText = usdDraft === null ? String(cfg?.jobs.askAboveUsd ?? 0) : usdDraft;

  // App self-update: version check on open, update on confirm.
  const [upd, setUpd] = useState<api.UpdateCheck | null>(null);
  const [updState, setUpdState] = useState<{ busy?: boolean; msg?: string; confirm?: boolean }>({});
  useEffect(() => { api.checkUpdate().then(setUpd).catch(() => {}); }, []);
  const doUpdate = async () => {
    setUpdState({ busy: true });
    try {
      const r = await api.runUpdate();
      if (r.ok && r.upToDate) setUpdState({ msg: 'Already up to date.' });
      else if (r.ok) setUpdState({ msg: 'Agent Manager is updating. Reload when the Space finishes rebuilding in 1–2 minutes.' });
      else if (r.reason === 'no-token') setUpdState({ msg: 'Add a write-scoped HF_TOKEN secret to the Space to enable updates.' });
      // The reason is the point: every one of these used to arrive as
      // "Request failed." with nothing to act on.
      else setUpdState({ msg: `Update failed (${r.reason})${r.detail ? `: ${r.detail}` : ''}` });
    } catch { setUpdState({ msg: 'Request failed.' }); }
  };

  // Installing the latest agent CLIs in place, one row at a time. Two presses
  // on purpose: the second one is the warning, because the install restarts the
  // sessions running the binary it replaces (a live CLI keeps the executable it
  // was exec'd with).
  const [cu, setCu] = useState<api.CliUpdateStatus | null>(null);
  const [agentDetails, setAgentDetails] = useState<string | null>(null);
  const [cuAsk, setCuAsk] = useState<string | null>(null);
  const [cuErr, setCuErr] = useState('');
  const loadCu = useCallback(() => api.getCliUpdate().then(setCu).catch(() => {}), []);
  useEffect(() => { loadCu(); }, [loadCu]);
  // Poll only while something is happening — an install is tens of seconds and
  // the row's own state is the progress indicator.
  useEffect(() => {
    if (!cu?.runningId) return undefined;
    const t = setInterval(loadCu, 1500);
    return () => clearInterval(t);
  }, [cu?.runningId, loadCu]);
  // The version beside each name came from a catalog read at page load. When a
  // run ends it is out of date by definition, so ask for a fresh one.
  const cuWasRunning = useRef(false);
  useEffect(() => {
    if (cuWasRunning.current && !cu?.runningId) onClisChanged?.();
    cuWasRunning.current = !!cu?.runningId;
  }, [cu?.runningId, onClisChanged]);
  const cuItems = new Map((cu?.items || []).map((i) => [i.id, i]));
  const cuExcluded = new Map((cu?.excluded || []).map((e) => [e.id, e]));
  const doCliUpdate = async (id: string) => {
    setCuErr('');
    setCuAsk(null);
    try { setCu(await api.runCliUpdate(id)); } catch (e) { setCuErr((e as Error).message || 'Could not start the update.'); }
  };

  const doRelaunch = async () => {
    setRelaunch({ busy: true });
    try {
      const r = await api.relaunchSpace();
      if (r.ok) setRelaunch({ msg: 'The Space is reinstalling the CLIs. Reload when it restarts in 1–2 minutes.' });
      else if (r.reason === 'no-token') setRelaunch({ msg: 'Add a write-scoped HF_TOKEN Space secret or choose Factory reboot in the Space settings.' });
      else setRelaunch({ msg: `Couldn’t update the CLIs (${r.reason}).` });
    } catch { setRelaunch({ msg: 'Request failed.' }); }
  };

  const index = useContext(SettingsIndex);
  const hasDemo = !!onToggleDemo;
  const hasTrace = !!onOpenSharedTrace;
  useEffect(() => {
    index([
      { page: 'general', label: 'Theme', keywords: 'appearance light dark system', target: 'pref-theme' },
      { page: 'general', label: 'Update Agent Manager', keywords: 'updates rebuild update app', target: 'update-app' },
      { page: 'general', label: 'Update all CLIs', keywords: 'updates relaunch factory reboot update clis agent clis', target: 'update-clis' },
      { page: 'general', label: 'Push notifications', target: 'pref-push' },
      { page: 'general', label: 'Auto-archive after', keywords: 'inactive sessions', target: 'pref-archive' },
      { page: 'general', label: 'Restore sessions after a reboot', keywords: 'restart continue unfinished work', target: 'pref-revive' },
      ...hasDemo ? [{ page: 'general' as const, label: 'Demo mode', target: 'pref-demo' }] : [],
      ...clis.filter(isAgent).map(c => ({ page: 'agents' as const, label: c.label, keywords: 'cli update setup', target: 'agent-' + c.id })),
      ...hasTrace ? [{ page: 'agents' as const, label: 'Open a shared trace', target: 'shared-trace' }] : [],
      { page: 'cron', label: 'Cron jobs', keywords: 'scheduled prompts' },
      { page: 'boards', label: 'Board invites', keywords: 'personal external' },
      { page: 'compute', label: 'Web artifacts', keywords: 'visibility public private', target: 'artifacts' },
      { page: 'compute', label: 'HF Jobs', keywords: 'cost threshold GPU', target: 'jobs' },
      { page: 'maintenance', label: 'Storage', keywords: 'bucket home space', target: 'storage' },
      ...info?.devPreview ? [{ page: 'maintenance' as const, label: 'Dev preview', target: 'dev-preview' }] : [],
      ...secretKeys.map(k => ({ page: 'secrets' as const, label: k, target: 'secret-' + k })),
    ]);
  }, [index, clis, info?.devPreview, secretKeys, hasDemo, hasTrace]);

  const configFlag = (
    <SaveFlag kind="config" onAdopt={(theirs) => {
      const taken = theirs as api.AmConfig;
      cfgAsked.current = JSON.stringify(taken);
      setUsdDraft(null);
      setCfg(taken);
    }} />
  );
  return (
    <>
        {page === 'general' && (
          <div className="settings-page">
            <h2>Preferences</h2>
            <h3>Theme</h3>
            <Themes theme={theme} onTheme={onTheme} />

            <h3>Updates</h3>
            <div className="setting-row" id="update-app" tabIndex={-1}>
              <div>
                <div className="s-label">Agent Manager</div>
                <div className="s-help">
                  Rebuild the Space with the latest code from{' '}
                  {upd?.sourceUrl
                    ? <a href={upd.sourceUrl} target="_blank" rel="noreferrer">{upd.source}</a>
                    : 'the upstream repo'}.
                  {upd?.ok && !upd.behind && <div>Current version <span className="mono">{(upd.current || '').slice(0, 7)}</span></div>}
                  {upd?.ok && upd.behind && <div>Update available · <span className="mono">{(upd.current || '').slice(0, 7)} → {(upd.latest || '').slice(0, 7)}</span></div>}
                </div>
                {updState.confirm && (
                  <div className="s-help" role="status">This will overwrite any edits to the app code in this Space.</div>
                )}
              </div>
              {upd?.ok && !upd.behind ? (
                <button className="btn-ghost" disabled>Up to date</button>
              ) : upd?.ok && upd.canUpdate && updState.confirm ? (
                <span className="confirm-del">
                  <button className="btn-primary" onClick={doUpdate}>Replace code and rebuild</button>
                  <button className="btn-ghost" onClick={() => setUpdState({})}>Cancel</button>
                </span>
              ) : (
                <button className={upd?.canUpdate ? 'btn-primary' : 'btn-ghost'}
                  disabled={!upd?.ok || !upd.canUpdate || updState.busy}
                  title={upd?.ok && !upd.canUpdate ? 'Needs a write-scoped HF_TOKEN Space secret' : undefined}
                  onClick={() => setUpdState({ confirm: true })}>
                  {updState.busy ? 'Updating Agent Manager…' : 'Update Agent Manager'}
                </button>
              )}
            </div>
            {updState.msg && <div className="s-help" style={{ marginTop: 6 }}>{updState.msg}</div>}

            <div className="setting-row" id="update-clis" tabIndex={-1}>
              <div>
                <div className="s-label">Agent CLIs</div>
                <div className="s-help">
                  A factory reboot reinstalls every agent CLI at its latest version. Saved sessions stay on the bucket.
                </div>
                {!info?.canRelaunch && (
                  <div className="s-help" style={{ marginTop: 6 }}>
                    Add a write-scoped <span className="mono">HF_TOKEN</span> Space secret to enable this button.
                    You can also choose <b>Factory reboot</b> in your Space settings on Hugging Face.
                  </div>
                )}
                {relaunch.confirm && (
                  <div className="s-help" role="status">This will interrupt all running sessions on the Space.</div>
                )}
              </div>
              {info?.canRelaunch && relaunch.confirm ? (
                <span className="confirm-del">
                  <button className="btn-primary" onClick={doRelaunch}>Reboot and update CLIs</button>
                  <button className="btn-ghost" onClick={() => setRelaunch({})}>Cancel</button>
                </span>
              ) : (
                <button className="btn-ghost" disabled={!info?.canRelaunch || relaunch.busy}
                  title={!info?.canRelaunch ? 'Needs a write-scoped HF_TOKEN Space secret' : undefined}
                  onClick={() => setRelaunch({ confirm: true })}>
                  {relaunch.busy ? 'Updating CLIs…' : 'Update all CLIs'}
                </button>
              )}
            </div>
            {relaunch.msg && <div className="s-help" style={{ marginTop: 6 }}>{relaunch.msg}</div>}

            <h3>This device</h3>
            <PushRow />

            <h3>Sessions{configFlag}</h3>
            <ReadErrorNote kind="config" />
            <DerivedNote kind="config" />
            {cfg && (
              <>
                <div className="setting-row">
                  <div>
                    <label className="s-label" htmlFor="pref-archive">Auto-archive after</label>
                    <div className="s-help">Find inactive sessions under Archived in the sidebar.</div>
                  </div>
                  <select className="cfg-input archive-after" id="pref-archive" value={cfg.archive.after}
                    onChange={e => setCfg({ ...cfg, archive: { after: e.target.value as typeof cfg.archive.after } })}>
                    <option value="week">1 week</option>
                    <option value="month">1 month</option>
                    <option value="never">Never</option>
                  </select>
                </div>
                <div className="setting-row" id="pref-revive" tabIndex={-1}>
                  <div>
                    <div className="s-label">Restore sessions after a reboot</div>
                    <div className="s-help">Include agents you used recently and any with running jobs.</div>
                  </div>
                  <span className="cfg-ctl">
                    <div className="seg cfg-seg" role="group" aria-label="Restore sessions after a reboot">
                      <button aria-pressed={!cfg.revive.enabled}
                        className={!cfg.revive.enabled ? 'on' : ''}
                        onClick={() => setCfg({ ...cfg, revive: { ...cfg.revive, enabled: false } })}
                      >Off</button>
                      {([1, 3, 7] as const).map((d) => (
                        <button
                          key={d} aria-pressed={cfg.revive.enabled && cfg.revive.days === d}
                          className={cfg.revive.enabled && cfg.revive.days === d ? 'on' : ''}
                          onClick={() => setCfg({ ...cfg, revive: { ...cfg.revive, enabled: true, days: d } })}
                        >{d === 1 ? '1 day' : `${d} days`}</button>
                      ))}
                    </div>
                  </span>
                </div>
                {cfg.revive.enabled && (
                  <div className="setting-row">
                    <div>
                      <div className="s-label">Continue unfinished work</div>
                      <div className="s-help">Send restored agents a prompt to pick up where they left off.</div>
                    </div>
                    <Switch label="Continue unfinished work" on={cfg.revive.continue !== false}
                      toggle={() => setCfg({ ...cfg, revive: { ...cfg.revive, continue: cfg.revive.continue === false } })} />
                  </div>
                )}
              </>
            )}
            {onToggleDemo && (
              <div className="setting-row" id="pref-demo" tabIndex={-1}>
                <div>
                  <div className="s-label">Demo mode</div>
                  <div className="s-help">Hide current sessions without deleting them.</div>
                </div>
                <Switch label="Demo mode" on={!!demoMode} toggle={onToggleDemo} />
              </div>
            )}
          </div>
        )}

        {page === 'agents' && (
          <div className="settings-page">
            <h2>Agents</h2>
            <div className="agent-rows">
              <div className="agent-row agent-head" aria-hidden="true"><span>Agent</span><span>Version</span><span>Status</span></div>
              {clis.filter(isAgent).map((c) => {
                const ready = c.available && c.ready;
                const upd = cuItems.get(c.id);
                const noUpd = cuExcluded.get(c.id);
                const mine = cu?.runningId === c.id;
                const asking = cuAsk === c.id;
                const expanded = agentDetails === c.id;
                const panes = upd?.willRestart || [];
                const working = panes.filter((p) => p.state === 'working').length;
                const stale = (cu?.stale || []).filter((p) => p.cli === c.id);
                return (
                  <div key={c.id} id={'agent-' + c.id} tabIndex={-1} className="agent-row-wrap">
                    <div className="agent-row">
                      <span className="ar-identity">
                        <Logo cli={c.id} size={20} tint={c.color} />
                        <span className="ar-name">{c.label}</span>
                        <DeprecatedNotice note={deprecationNote(c)} />
                      </span>
                      <span className="ar-ver mono">{c.available && c.version ? c.version : '—'}</span>
                      <span className={`ar-state${ready ? ' ok' : ''}`}>
                        {!c.available ? 'Unavailable' : ready ? 'Ready' : 'Needs setup'}
                      </span>
                      <span className="ar-upd">
                        {upd && (
                          <button
                            className={`ar-upd-btn${asking ? ' on' : ''}`}
                            title={mine ? 'updating…' : `Install the latest ${c.label} (${upd.npm})`}
                            aria-label={`Update ${c.label}`}
                            disabled={!!cu?.runningId}
                            onClick={() => { setCuErr(''); loadCu(); setCuAsk(asking ? null : c.id); }}
                          >{mine ? 'Updating…' : 'Update'}</button>
                        )}
                        <button className="ar-detail" aria-expanded={expanded}
                          aria-label={`Details for ${c.label}`} onClick={() => setAgentDetails(expanded ? null : c.id)}>
                          <span aria-hidden="true">›</span>
                        </button>
                      </span>
                    </div>
                    {expanded && (
                      <div className="s-help ar-help">
                        {c.available ? c.setup || 'Sign in inside a session or configure a key in your Space secrets.'
                          : 'This CLI is unavailable on this Space.'}
                        {noUpd && <div>Cannot update here. {noUpd.reason}</div>}
                      </div>
                    )}

                    {asking && upd && !cu?.runningId && (
                      <div className={`cu-confirm${working ? ' hot' : ''}`}>
                        <div>
                          Installs the latest <span className="mono">{upd.npm}</span> into the Space&rsquo;s own npm
                          prefix &mdash; no rebuild.{' '}
                          {panes.length === 0
                            ? `No sessions are running ${c.label}, so nothing restarts.`
                            : 'A running CLI keeps the binary it started with, so the sessions using it restart. Conversations are resumed; work in flight is not.'}
                        </div>
                        {panes.length > 0 && (
                          <>
                            <div className="cu-count">
                              {panes.length} session{panes.length === 1 ? '' : 's'} will restart
                              {working > 0
                                ? <>, <b>{working} of them working right now</b> &mdash; {working === 1 ? 'that session loses' : 'those sessions lose'} whatever is mid-task.</>
                                : <> &mdash; none are working.</>}
                            </div>
                            <ul className="cu-panes">
                              {panes.map((p) => (
                                <li key={p.id}>
                                  <span className={`cu-dot${p.state === 'working' ? ' hot' : ''}`} />
                                  <span className="cu-pane-name">{p.name}</span>
                                  <span className="mono cu-quiet">{p.state}</span>
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                        <div className="cu-bar">
                          <button className="btn-primary" onClick={() => doCliUpdate(c.id)}>
                            {panes.length
                              ? `Update and restart ${panes.length} session${panes.length === 1 ? '' : 's'}`
                              : 'Update now'}
                          </button>
                          <button className="btn-ghost" onClick={() => setCuAsk(null)}>Cancel</button>
                        </div>
                      </div>
                    )}

                    {upd && upd.state !== 'idle' && (
                      <div className="ar-sub">
                        <div className={`cu-line${CU_TONE[upd.state] || ''}`}>{cuLine(upd)}</div>
                        {upd.error && <div className="cu-err mono">{upd.error}</div>}
                        {upd.restarted.map((r) => (
                          <div key={r.id} className={`cu-line${r.ok ? '' : ' bad'}`}>
                            {r.ok
                              ? `restarted ${r.name} (was ${r.was})`
                              : `could not restart ${r.name} — ${r.error}`}
                          </div>
                        ))}
                      </div>
                    )}

                    {stale.length > 0 && (
                      <div className="ar-sub">
                        <div className="cu-line bad">
                          still running the old binary: {stale.map((p) => p.name).join(', ')} — restart{' '}
                          {stale.length === 1 ? 'it' : 'them'} from the session menu
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {cuErr && <div className="s-warn">{cuErr}</div>}
            {cu && (
              <details className="s-help cu-foot">
                <summary>How CLI updates work</summary>
                {info?.spaceId ? (
                  <>
                    Updates install into <span className="mono">{cu.prefix || 'the npm prefix'}</span>, which is container
                    disk and is wiped on every Space restart. To keep them, put this line
                    in <span className="mono">{cu.installScript}</span> — it runs on every boot, and costs that time on
                    every start:
                    <code className="cu-snip">{cu.persistSnippet}</code>
                  </>
                ) : (
                  // Not a Space: the prefix is ordinary disk, nothing wipes it on
                  // restart, and install.sh-on-boot is a Space mechanism. Saying
                  // otherwise sends a local operator to fix a problem they do not
                  // have — and `prefix` being null here is itself worth flagging,
                  // because an unset NPM_CONFIG_PREFIX means npm writes wherever
                  // it defaults to, which may be root-owned.
                  <>
                    Updates install into{' '}
                    <span className="mono">{cu.prefix || 'npm\u2019s default global prefix'}</span> and persist like any
                    other global npm install.{!cu.prefix && (
                      <> Set <span className="mono">NPM_CONFIG_PREFIX</span> to a directory this
                      process owns, or <span className="mono">npm install -g</span> may need root.</>
                    )} Restart Agent Manager to pick up a new version.
                  </>
                )}
              </details>
            )}
            <h3>Shared sessions</h3>
            {onOpenSharedTrace && (
              <div className="setting-row row-top">
                <div>
                  <div className="s-label">Open a shared trace</div>
                  <div className="s-help">
                    Paste the dataset id or URL someone sent you. Private and gated shares work
                    too — this Space downloads with its own token.
                  </div>
                  <input
                    id="shared-trace" aria-label="Shared trace" className="cfg-input trace-open"
                    placeholder="user/session-name — or the dataset URL"
                    value={sharedTrace}
                    disabled={sharedTraceBusy}
                    onChange={(e) => { setSharedTrace(e.target.value); setSharedTraceErr(null); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') openSharedTrace(); }}
                  />
                  {sharedTraceErr && <div className="s-help s-err" role="alert">{sharedTraceErr}</div>}
                </div>
                <button
                  className="btn-ghost"
                  disabled={sharedTraceBusy || !sharedTrace.trim()}
                  onClick={openSharedTrace}
                >{sharedTraceBusy ? 'Fetching…' : 'Open'}</button>
              </div>
            )}
            <CodexSharedSessions />
          </div>
        )}

        {page === 'secrets' && (
          <div className="settings-page">
            <h2>Secrets &amp; variables<SaveFlag kind="secrets" onAdopt={(theirs) => {
              const taken = (theirs || {}) as Record<string, string>;
              notesAsked.current = JSON.stringify(taken);
              setNotes(taken);
            }} /></h2>
            <ReadErrorNote kind="secrets" />
            <DerivedNote kind="secrets" />
            <p className="s-help">Agents can read these descriptions in the environment skill. Leave out secret values.</p>
            {secretKeys.length === 0 ? (
              <div className="s-muted" style={{ marginTop: 8 }}>None detected.</div>
            ) : (
              <div className="secret-list">
                {secretKeys.map((k) => (
                  <div key={k} className="secret-row">
                    <label htmlFor={'secret-' + k} className="secret-name mono">{k}</label>
                    <textarea id={'secret-' + k}
                      className="secret-desc"
                      placeholder="What is this used for?"
                      rows={1}
                      value={notes[k] || ''}
                      onChange={(e) => setNotes({ ...notes, [k]: e.target.value })}
                    />
                  </div>
                ))}
              </div>
            )}
            <EnvironmentSkill />
          </div>
        )}

        {page === 'compute' && (
          <div className="settings-page">
            <h2>Artifacts &amp; compute{configFlag}</h2>
            <ReadErrorNote kind="config" />
            <DerivedNote kind="config" />
            <div className="s-help">Both policies are published to agents through the <span className="mono">environment</span> skill.</div>
            {cfg && (
              <>
                <h3>Artifacts</h3>
                <div className="setting-row" id="artifacts" tabIndex={-1}>
                  <div>
                    <div className="s-label">Web artifacts</div>
                    <div className="s-help">Let agents publish HTML reports and dashboards to a shared Space.</div>
                  </div>
                  <Switch label="Web artifacts" on={cfg.artifacts.enabled}
                    toggle={() => setCfg({ ...cfg, artifacts: { ...cfg.artifacts, enabled: !cfg.artifacts.enabled } })} />
                </div>
                <fieldset className="artifact-options" disabled={!cfg.artifacts.enabled}>
                  <div className="setting-row">
                    <div>
                      <div className="s-label">Artifacts Space</div>
                      <div className="s-help">Created by the first agent that needs it.</div>
                    </div>
                    <span className="cfg-ctl">
                      <input
                        aria-label="Artifacts Space" className="cfg-input mono"
                        placeholder={cfg.defaultArtifactsSpace || 'user/agent-artifacts'}
                        value={cfg.artifacts.space}
                        onChange={(e) => setCfg({ ...cfg, artifacts: { ...cfg.artifacts, space: e.target.value } })}
                      />
                    </span>
                  </div>
                  <div className="setting-row">
                    <div>
                      <div className="s-label">Default visibility</div>
                      <div className="s-help">Whether new artifact pages are visible to anyone with the link.</div>
                    </div>
                    <span className="cfg-ctl">
                      <div className="seg cfg-seg">
                        <button aria-pressed={cfg.artifacts.visibility === 'public'} className={cfg.artifacts.visibility === 'public' ? 'on' : ''} onClick={() => setCfg({ ...cfg, artifacts: { ...cfg.artifacts, visibility: 'public' } })}>public</button>
                        <button aria-pressed={cfg.artifacts.visibility === 'private'} className={cfg.artifacts.visibility === 'private' ? 'on' : ''} onClick={() => setCfg({ ...cfg, artifacts: { ...cfg.artifacts, visibility: 'private' } })}>private</button>
                      </div>
                    </span>
                  </div>
                </fieldset>
                <h3>HF Jobs</h3>
                <div className="setting-row">
                  <div>
                    <label className="s-label" htmlFor="jobs">Ask before spending more than</label>
                    <div className="s-help">Agents ask for approval above this estimated cost per job. Set $0 to always ask.</div>
                    {usdDraft !== null && usdValue === null && (
                      <div className="s-help cfg-bad-note">Not a number yet — the saved threshold is still ${cfg.jobs.askAboveUsd}.</div>
                    )}
                  </div>
                  <span className="cfg-ctl">
                    <span className="mono cfg-usd">$</span>
                    <input
                      className={`cfg-input cfg-num mono${usdDraft !== null && usdValue === null ? ' cfg-bad' : ''}`}
                      id="jobs" type="number" min={0} step={1}
                      value={usdText}
                      onChange={(e) => {
                        const typed = e.target.value;
                        setUsdDraft(typed);
                        // An empty box on the way to "17" is not a request to
                        // ask about every job. Nothing is sent until the field
                        // says a number again.
                        const n = usdOf(typed);
                        if (n !== null) setCfg({ ...cfg, jobs: { askAboveUsd: n } });
                      }}
                      onBlur={() => setUsdDraft(null)}
                    />
                  </span>
                </div>
              </>
            )}
          </div>
        )}

        {page === 'maintenance' && (
          <div className="settings-page">
            <h2>Maintenance</h2>
            {info?.devPreview && (
              <section className="devpv-section" id="dev-preview" tabIndex={-1} data-testid="dev-preview-section">
                <h3>Dev preview</h3>
                <p className="s-help">
                  Run an open pull request of <span className="mono">{info.devPreview.repo}</span>, or a stack of them
                  merged onto main in the order you pick, on this Space without a rebuild. Switching restarts the app
                  server, which restarts every running agent. Only this dev Space has this section.
                </p>
                <LazyPanel load={loadPreview} what="the preview panel" render={(m) => <m.default />} />
              </section>
            )}
            <h3>Space</h3>
            {info?.bucketUnverified && (
              <div className="s-warn">
                Can’t verify your storage bucket is private — without a write-scoped <span className="mono">HF_TOKEN</span> the
                app can’t discover which bucket is mounted. A public bucket exposes everything agents saved (including
                credentials). Double-check the bucket is <b>Private</b>, or add an <span className="mono">HF_TOKEN</span> secret to enable the automatic check.
              </div>
            )}
            <div className="kv" id="storage" tabIndex={-1}>
              <div><span>Space</span><b>{info?.spaceId || '—'}</b></div>
              <div><span>Durable storage</span><b className="mono">{info?.dataDir || '—'}</b></div>
              <div><span>Home</span><b className="mono">{info?.home || '—'}</b></div>
              <div><span>terminal</span><b>{info?.ghostty ? 'libghostty' : 'unavailable'}</b></div>
            </div>

          </div>
        )}

        {page === 'boards' && (
          <div className="settings-page">
            <h2>Boards</h2>
            <p className="s-help">Use + Agents on a board to create or link agents.</p>
            <LazyPanel load={loadBoards} what="the boards page" render={(m) => (
              <m.default
                boards={boards}
                links={boardLinks}
                sessions={sessions}
                cliMap={Object.fromEntries(clis.map((c) => [c.id, c]))}
                onChanged={onBoardsChanged || (() => {})}
                onSignInBoard={onSignInBoard || (() => {})}
                onAuthorizeBoard={onAuthorizeBoard}
              />
            )} />
          </div>
        )}

        {page === 'usage' && (
          <div className="settings-page wide">
            <h2>Usage</h2>
            <LazyPanel load={loadUsage} what="the usage page" render={(m) => <m.default />} />
          </div>
        )}

        {page === 'apilog' && (
          <div className="settings-page wide">
            <h2>API log</h2>
            <p className="s-help">
              Every call that changed something, plus the waits that resolved — who asked whom to do
              what, when, and in their own words. Full non-secret content is retained; new entries use
              best-effort filtering for recognizable credentials. This remains sensitive private data:
              deleting the source does not delete its audit copy, and older entries were not rewritten.
            </p>
            <LazyPanel load={loadApiLog} what="the API log" render={(m) => <m.default />} />
          </div>
        )}

        {page === 'skills' && (
          <div className="settings-page wide">
            <h2>Skills</h2>
            <p className="s-help">Saved skills are available as <span className="mono">SKILL.md</span> to every agent in new sessions.</p>
            <LazyPanel load={loadSkills} what="the skills editor" render={(m) => <m.default />} />
          </div>
        )}

        {page === 'cron' && (
          <div className="settings-page wide cron-page">
            <h2>Schedules</h2>
            <p className="s-help cron-intro">Send a prompt to an agent on a schedule. Jobs persist across Space restarts; if the named agent does not exist when a job fires, it is created first.</p>
            <LazyPanel load={loadCron} what="the cron page" render={(m) => <m.default clis={clis} />} />
          </div>
        )}
    </>
  );
}
