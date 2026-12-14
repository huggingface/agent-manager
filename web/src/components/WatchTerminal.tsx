import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { MODE_CTRL, THEMES } from './TerminalPane';

// The agent's live screen, watch-only, for the board's Terminal card.
// It connects with ?watch=1: the server never starts a stopped session for it,
// never gives it control of the grid and ignores anything it sends. On this
// side the terminal takes no keys (disableStdin), never focuses and sends
// nothing. The font shrinks so the agent's full width fits the card.
export default function WatchTerminal({ sessionId }: { sessionId: string }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [note, setNote] = useState<string | null>('Connecting…');

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const term = new Terminal({
      fontFamily: "'Geist Mono', ui-monospace, 'SF Mono', Menlo, 'Cascadia Code', monospace",
      fontSize: 11,
      disableStdin: true,
      cursorBlink: false,
      scrollback: 2000,
      theme: THEMES[theme],
    });
    term.open(box);
    term.textarea?.setAttribute('tabindex', '-1'); // never reachable by keyboard focus

    // Fit the agent's grid into the card by font size (the grid is the agent's,
    // not ours): measure the rendered screen and scale the font to fill the box.
    const fitFont = () => {
      const w = box.clientWidth - 8, h = box.clientHeight - 8;
      const screen = box.querySelector('.xterm-screen') as HTMLElement | null;
      if (w <= 0 || h <= 0 || !screen || !screen.offsetWidth || !screen.offsetHeight) return;
      const cur = term.options.fontSize || 11;
      const next = Math.max(6, Math.min(16, Math.floor(cur * Math.min(w / screen.offsetWidth, h / screen.offsetHeight) * 4) / 4));
      if (Math.abs(next - cur) >= 0.25) term.options.fontSize = next;
    };
    // Re-fit when the card resizes and when xterm redraws at a new font size, so
    // the font converges on the largest size that fits.
    const ro = new ResizeObserver(() => fitFont());
    ro.observe(box);
    const screenEl = box.querySelector('.xterm-screen');
    if (screenEl) ro.observe(screenEl);

    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws?session=${encodeURIComponent(sessionId)}&cols=${term.cols}&rows=${term.rows}&watch=1`);
      ws.binaryType = 'arraybuffer';
      const sock = ws;
      sock.onopen = () => setNote(null);
      sock.onmessage = (e) => {
        if (typeof e.data === 'string' && e.data.startsWith(MODE_CTRL)) {
          try {
            const m = JSON.parse(e.data.slice(MODE_CTRL.length));
            if ((m.t === 'grid' || m.t === 'restore') && m.cols > 0 && m.rows > 0) {
              term.write('', () => {
                if (m.reset) { term.reset(); term.clear(); }
                if (term.cols !== m.cols || term.rows !== m.rows) term.resize(m.cols, m.rows);
                fitFont();
              });
            }
          } catch { /* ignore */ }
          return;
        }
        term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer));
      };
      sock.onclose = (e) => {
        if (closed || sock !== ws) return;
        if (/not running/.test(e.reason || '')) { setNote('The agent is stopped. Open it in AM to start it.'); return; }
        if (e.code === 4000) { setNote('The agent exited.'); return; }
        setNote('Reconnecting…');
        retry = setTimeout(connect, 3000);
      };
    };
    connect();

    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      try { ws?.close(); } catch { /* ignore */ }
      ro.disconnect();
      term.dispose();
    };
  }, [sessionId]);

  return (
    <div className="am-watch-term">
      <div ref={boxRef} className="am-watch-term-box" />
      {note && <div className="am-watch-term-note">{note}</div>}
    </div>
  );
}
