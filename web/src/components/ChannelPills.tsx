import { useMemo, useRef, useState } from 'react';
import type { BoardChannelInfo } from '../api';
import { CloseGlyph } from './icons';

// Chosen channels as removable pills, plus a type-to-filter box for adding more.
// Scales to boards with dozens of channels: only matches are listed, at most 8.
export default function ChannelPills({
  channels,
  selected,
  onAdd,
  onRemove,
  busyIds,
  label,
  emptyText = 'No public channels yet.',
}: {
  channels: BoardChannelInfo[];
  selected: Set<number>;
  onAdd: (c: BoardChannelInfo) => void;
  onRemove: (c: BoardChannelInfo) => void;
  busyIds?: Set<number>;
  label: string;
  emptyText?: string;
}) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const chosen = useMemo(() => channels.filter((c) => selected.has(c.id)), [channels, selected]);
  const matches = useMemo(() => {
    const needle = q.trim().replace(/^#/, '').toLowerCase();
    return channels
      .filter((c) => !selected.has(c.id) && (!needle || c.name.toLowerCase().includes(needle)))
      .slice(0, 8);
  }, [channels, selected, q]);

  if (channels.length === 0) return <div className="s-help">{emptyText}</div>;

  const pick = (c: BoardChannelInfo) => {
    onAdd(c);
    setQ('');
    setHi(0);
    inputRef.current?.focus();
  };

  return (
    <div className="am-chan-pills" role="group" aria-label={label}>
      {chosen.map((c) => (
        <span key={c.id} className="am-chan-pill">
          #{c.name}
          <button
            type="button"
            aria-label={`Remove #${c.name}`}
            title={`Remove #${c.name}`}
            disabled={busyIds?.has(c.id)}
            onClick={() => onRemove(c)}
          >
            <CloseGlyph />
          </button>
        </span>
      ))}
      <div className="am-chan-search">
        <input
          ref={inputRef}
          value={q}
          placeholder={chosen.length ? 'Add channel…' : 'Type to find a channel…'}
          aria-label={`${label}: search`}
          onChange={(e) => { setQ(e.target.value); setHi(0); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, matches.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); if (matches[hi]) pick(matches[hi]); }
            else if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); }
            else if (e.key === 'Backspace' && !q && chosen.length) onRemove(chosen[chosen.length - 1]);
          }}
        />
        {open && matches.length > 0 && (
          <ul className="am-chan-menu" role="listbox">
            {matches.map((c, i) => (
              <li
                key={c.id}
                role="option"
                aria-selected={i === hi}
                className={i === hi ? 'on' : ''}
                onMouseDown={(e) => { e.preventDefault(); if (!busyIds?.has(c.id)) pick(c); }}
                onMouseEnter={() => setHi(i)}
              >
                #{c.name}
              </li>
            ))}
          </ul>
        )}
        {open && q.trim() && matches.length === 0 && <div className="am-chan-menu am-chan-none">No match</div>}
      </div>
    </div>
  );
}
