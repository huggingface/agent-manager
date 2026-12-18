import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteInfo, RemoteMessage, Session } from '../types';
import { REMOTE_STATE_LABEL } from '../types';
import * as api from '../api';
import { renderMarkdown } from '../lib/markdown';
import FileLinkContent, { FileLinkScope } from './FileLinkContent';
import { AckGlyph } from './icons';

// Watch-only live message log for a remote agent, used in the board's Terminal
// card instead of WatchTerminal (a remote agent has no local PTY or WebSocket).
// Never takes focus, has no composer, and never auto-opens the connect popover.
const POLL_MS = 2000;
const MAX_RENDER = 2000;

export default function WatchRemoteLog({ session }: { session: Session }) {
  const [info, setInfo] = useState<RemoteInfo | null>(null);
  const [messages, setMessages] = useState<RemoteMessage[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const cursor = useRef(0);
  const atBottom = useRef(true);

  const absorb = useCallback((incoming: RemoteMessage[]) => {
    if (!incoming.length) return;
    setMessages((prev) => {
      const seen = new Set(prev.map((m) => m.seq));
      const merged = [...prev, ...incoming.filter((m) => !seen.has(m.seq))];
      merged.sort((a, b) => a.seq - b.seq);
      return merged.length > MAX_RENDER ? merged.slice(-MAX_RENDER) : merged;
    });
    cursor.current = Math.max(cursor.current, ...incoming.map((m) => m.seq));
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    let inFlight = false;
    cursor.current = 0;
    setMessages([]);
    setInfo(null);
    setErr(null);
    const tick = async () => {
      if (inFlight || ctl.signal.aborted) return;
      inFlight = true;
      try {
        const r = await api.getRemoteLog(session.id, cursor.current, ctl.signal);
        if (ctl.signal.aborted) return;
        const { messages: msgs, ...rest } = r;
        setInfo(rest);
        absorb(msgs);
        setErr(null);
      } catch {
        if (!ctl.signal.aborted) setErr('lost contact with the manager');
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const t = setInterval(() => { void tick(); }, POLL_MS);
    return () => { ctl.abort(); clearInterval(t); };
  }, [session.id, absorb]);

  useEffect(() => {
    const el = bodyRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const state = info?.state || session.state;
  const stateLabel = REMOTE_STATE_LABEL[state];
  const rendered = useMemo(
    () => messages.map((m) => ({ ...m, html: m.role === 'agent' ? renderMarkdown(m.text) : '' })),
    [messages],
  );

  return (
    <FileLinkScope session={session.id}>
      <div
        className="rp-body"
        ref={bodyRef}
        onScroll={() => {
          const el = bodyRef.current;
          if (el) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        style={{ fontSize: '12px' }}
      >
        {rendered.map((m) => (
          m.role === 'system' ? (
            <div key={m.seq} className="rp-sys">· {m.text}</div>
          ) : m.role === 'user' ? (
            <div key={m.seq} className="rp-user">
              <span className="rp-caret">❯</span>
              <div className="rp-user-body">
                <span className="rp-user-text">{m.text}</span>
                <span className="rp-receipt">
                  {m.seq <= (info?.deliveredThrough ?? 0)
                    ? <AckGlyph className="rp-ack" />
                    : <span className="rp-pending" title="the agent has not collected this yet">pending</span>}
                </span>
              </div>
            </div>
          ) : (
            <FileLinkContent key={m.seq} className="rp-agent" html={m.html} />
          )
        ))}
        <div className="cx-running mono rp-run">
          <span className={`status ${state}`} aria-hidden="true" />
          {stateLabel}
        </div>
        {err && <div className="rp-err">{err}</div>}
      </div>
    </FileLinkScope>
  );
}
