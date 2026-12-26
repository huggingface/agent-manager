import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { MODE_CTRL, THEMES } from './TerminalPane';

// The agent's live screen, watch-only, for the board's Terminal card.
// It connects with ?watch=1: the server never starts a stopped session for it,
// never gives it control of the grid and ignores anything it sends. On this
// side the terminal takes no keys (disableStdin), never focuses and sends
// nothing. The font shrinks so the agent's full width fits the card, and the
// card then takes the height of the drawn screen: an agent pane that is wider
// than the card would otherwise leave an empty band under its last row.
const FONT = "'Geist Mono', ui-monospace, 'SF Mono', Menlo, 'Cascadia Code', monospace";

export default function WatchTerminal({ sessionId }: { sessionId: string }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [note, setNote] = useState<string | null>('Connecting…');

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: 11,
      disableStdin: true,
      cursorBlink: false,
      scrollback: 2000,
      theme: THEMES[theme],
    });
    term.open(box);
    term.textarea?.setAttribute('tabindex', '-1'); // never reachable by keyboard focus

    // Fit the agent's grid into the card by font size (the grid is the agent's,
    // not ours): from the font's own character width and the grid's cols x rows.
    // Measured like xterm measures its cells: a hidden span in the page's font.
    const charRatio = () => {
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${FONT};font-size:100px`;
      probe.textContent = 'W'.repeat(20);
      box.appendChild(probe);
      const r = probe.getBoundingClientRect().width / 2000;
      probe.remove();
      return r > 0.3 ? r : 0.62;
    };
    // xterm rounds cells to whole pixels, so start from an estimate a little too
    // large and step down until the drawn screen fits (scaling it would blur).
    // The room the screen may take: the card's own height limit less its header.
    // Read from the card, not from this box, because the box is sized to the
    // drawn screen below and would otherwise feed its own result back in.
    const wrap = box.parentElement as HTMLElement;
    const card = wrap.closest('.am-term-preview') as HTMLElement | null;
    const roomH = () => {
      if (!card) return wrap.clientHeight;
      const limit = parseFloat(getComputedStyle(card).maxHeight);
      const head = card.querySelector('.am-term-preview-head') as HTMLElement | null;
      if (!Number.isFinite(limit)) return wrap.clientHeight;
      return Math.max(60, Math.floor(limit - (head?.offsetHeight || 0) - 2));
    };
    const hug = (h: number) => { if (card) wrap.style.height = `${Math.round(h)}px`; };
    hug(roomH());
    let tries = 0;
    const shrinkToFit = () => {
      const screen = box.querySelector('.xterm-screen') as HTMLElement | null;
      if (!screen || !screen.offsetWidth) return;
      const room = roomH();
      const over = screen.offsetWidth > box.clientWidth - 8 || screen.offsetHeight > room - 8;
      const cur = term.options.fontSize || 11;
      if (over && cur > 6 && tries++ < 12) {
        term.options.fontSize = cur - 0.5;
        requestAnimationFrame(() => requestAnimationFrame(shrinkToFit));
        return;
      }
      hug(Math.min(room, screen.offsetHeight + 8));
    };
    const fitFont = () => {
      const w = box.clientWidth - 8, h = roomH() - 8;
      if (w <= 0 || h <= 0 || !term.cols || !term.rows) return;
      const byW = w / (term.cols * charRatio());
      const byH = h / (term.rows * 1.2);
      const next = Math.max(6, Math.min(16, Math.ceil(Math.min(byW, byH) * 2) / 2 + 0.5));
      if (term.options.fontSize !== next) term.options.fontSize = next;
      tries = 0;
      requestAnimationFrame(() => requestAnimationFrame(shrinkToFit));
    };
    // Re-fit when the card resizes (and on each grid change below).
    const ro = new ResizeObserver(() => fitFont());
    ro.observe(box);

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
        if (e.code === 4004) { setNote(e.reason || 'Terminal unavailable.'); return; }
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
