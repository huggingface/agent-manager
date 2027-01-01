// Keep the navigation and exit available even while the SettingsView chunk loads.
import { createContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AmMark, BarsGlyph, BoardGlyph, CloseGlyph, DocGlyph, GridGlyph, InfoGlyph, KeyGlyph,
  ListGlyph, PulseGlyph, RefreshGlyph, SearchGlyph, SlidersGlyph, TerminalGlyph,
} from './icons';

const groups = [
  { label: 'Workspace', pages: [
    ['general', 'Preferences', SlidersGlyph],
    ['agents', 'Agents', TerminalGlyph],
    ['boards', 'Boards', BoardGlyph],
    ['skills', 'Skills', DocGlyph],
    ['cron', 'Schedules', ListGlyph],
  ] },
  { label: 'Space', pages: [
    ['compute', 'Artifacts & compute', GridGlyph],
    ['secrets', 'Secrets & variables', KeyGlyph],
    ['maintenance', 'Maintenance', RefreshGlyph],
  ] },
  { label: 'Activity', pages: [
    ['usage', 'Usage', BarsGlyph],
    ['apilog', 'API log', PulseGlyph],
  ] },
] as const;

const pages = groups.flatMap(g => [...g.pages]);
export type SettingsPage = (typeof pages)[number][0];
export type Setting = { page: SettingsPage; label: string; target?: string; keywords?: string };
// The lazy page supplies search terms, including the detected names. Descriptions
// and values never enter the index.
export const SettingsIndex = createContext<(items: Setting[]) => void>(() => {});

export default function SettingsShell({ page, onPage, onClose, onShowWelcome, mobile = window.matchMedia('(max-width: 720px)').matches, children }: {
  page: SettingsPage;
  onPage: (p: SettingsPage) => void;
  onClose: () => void;
  onShowWelcome?: () => void;
  mobile?: boolean;
  children: ReactNode;
}) {
  const [menu, setMenu] = useState(false);
  const [items, setItems] = useState<Setting[]>([]);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<Setting | null>(null);
  const term = query.trim().toLowerCase();
  const hits = term ? [
    ...pages.map(([page, label]): Setting => ({ page, label })),
    ...items,
  ].filter(i => (i.label + ' ' + (i.keywords || '')).toLowerCase().includes(term)).sort((a, b) =>
    Number(b.label.toLowerCase() === term) - Number(a.label.toLowerCase() === term)) : [];

  function choose(item: Setting) {
    setQuery('');
    setMenu(false);
    setSelection(item);
    onPage(item.page);
  }

  useLayoutEffect(() => {
    setMenu(false);
    if (main.current) main.current.scrollTop = 0;
  }, [page, mobile]);

  useLayoutEffect(() => {
    if (!main.current || !selection || selection.page !== page) return;
    main.current.scrollTop = 0;
    const target = selection.target && document.getElementById(selection.target);
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
    } else main.current.focus({ preventScroll: true });
    setSelection(null);
  }, [page, selection]);

  function openSearch() {
    if (!mobile || menu) {
      search.current?.select();
      return;
    }
    setMenu(true);
    requestAnimationFrame(() => search.current?.select());
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key !== '/' && e.key !== 'Escape') return;
      if (document.querySelector('dialog[open]') || e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
      const editing = (e.target as HTMLElement)?.closest?.('input,textarea,select,[contenteditable="true"]');
      if (e.key === '/' && !editing) {
        e.preventDefault();
        openSearch();
      } else if (e.key === 'Escape') {
        if (query) setQuery('');
        else if (menu) { setMenu(false); main.current?.focus(); }
        else if (e.target === search.current) search.current?.blur();
        else if (!editing) onClose();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [mobile, menu, query, onClose]);

  const close = (
    <button className="icon-btn settings-close" onClick={onClose} title="Back" aria-label="Close settings"><span>Esc</span><CloseGlyph /></button>
  );
  return (
    <div className={`app settings${menu ? ' menu-open' : ''}`}>
      <div className="brand settings-bar">
        <button className="icon-btn settings-menu" aria-label="Settings menu" aria-expanded={menu}
          onClick={() => { setMenu(!menu); setQuery(''); }}>☰</button>
        <h1><AmMark /> Settings</h1>
        <button className="icon-btn settings-menu" aria-label="Search" onClick={openSearch}><SearchGlyph /></button>
        {mobile && close}
      </div>
      <aside className="settings-rail">
        <div className="settings-search">
          <SearchGlyph />
          <input ref={search} type="search" aria-label="Search settings" placeholder="Search settings" value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && hits.length && !e.nativeEvent.isComposing) choose(hits[0]); }} />
          {!query && <kbd>/</kbd>}
        </div>
        <nav className="settings-nav" aria-label="Settings">
          {term ? (
            <>
              <div className="settings-group" role="status">{hits.length ? 'Results' : 'No settings found'}</div>
              {hits.map(item => (
                <button className="settings-navitem settings-hit" key={item.target || item.label} onClick={() => choose(item)}>
                  {item.label}
                  {item.target && <small>{pages.find(([id]) => id === item.page)?.[1]}</small>}
                </button>
              ))}
            </>
          ) : groups.map(group => (
            <div key={group.label}>
              <div className="settings-group">{group.label}</div>
              {group.pages.map(([id, label, Icon]) => (
                <button key={id} className={`settings-navitem${page === id ? ' active' : ''}`}
                  aria-current={page === id ? 'page' : undefined} onClick={() => choose({ page: id, label })}>
                  <Icon />{label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        {onShowWelcome && <button className="settings-navitem settings-guide" onClick={onShowWelcome}><InfoGlyph />Welcome guide</button>}
      </aside>
      <div className="main settings-main" ref={main} tabIndex={-1}>
        {!mobile && <div className="brand settings-exit">{close}</div>}
        <SettingsIndex.Provider value={setItems}>{children}</SettingsIndex.Provider>
      </div>
    </div>
  );
}
