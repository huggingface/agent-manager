import type { ReactNode } from 'react';

// Shared minimal stroke glyphs (inherit currentColor, scale to their box).
// One pen for the whole UI: 16px grid, 1.2 stroke, round joins.
const G = ({ className, children }: { className?: string; children: ReactNode }) => (
  <svg className={className} width="1em" height="1em" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round">
    {children}
  </svg>
);

export const FolderGlyph = ({ className, open = false }: { className?: string; open?: boolean }) => (open ? (
  <G className={className}>
    <path d="M2 12.25V4.25a1 1 0 0 1 1-1h2.85a1 1 0 0 1 .7.3l.9.9h4.9a1 1 0 0 1 1 1v1.1" />
    <path d="M2 12.4l1.7-4.05a1 1 0 0 1 .92-.6h9.36a1 1 0 0 1 .94 1.35l-1.3 3.5a1 1 0 0 1-.94.65H3a1 1 0 0 1-1-1z" />
  </G>
) : (
  <G className={className}>
    <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1a1 1 0 0 1 .7.3l.9.9h5.1a1 1 0 0 1 1 1v6.1a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" />
  </G>
));

export const FileGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M4 1.75h5L12.25 5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.75a1 1 0 0 1 1-1z" />
    <path d="M8.75 1.9V5.25h3.35" />
  </G>
);

export const SlidersGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
    <circle cx="10" cy="4.5" r="1.5" fill="var(--panel, #fff)" />
    <circle cx="6" cy="8" r="1.5" fill="var(--panel, #fff)" />
    <circle cx="11" cy="11.5" r="1.5" fill="var(--panel, #fff)" />
  </G>
);

export const ListGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M5.6 4.2h8.2M5.6 8h8.2M5.6 11.8h8.2" />
    <circle cx="2.6" cy="4.2" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="2.6" cy="8" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="2.6" cy="11.8" r="0.9" fill="currentColor" stroke="none" />
  </G>
);

// A remote agent: `> <` facing each other inside a circle — the machine-to-machine
// connection sign, not a vendor logo. The gap is the point: two ends reaching
// toward each other across a distance.
export const RemoteGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    {/* Thin ring, bold chevrons: at 16px the ring plus fine inner detail muddles
        into a circled X, so the enclosure recedes and the marks carry the glyph.
        `>` rides high-left and `<` low-right, overlapping by 0.8u horizontally
        while their facing arms stay parallel with ~1.9u of clear air — two ends
        passing each other, never crossing. */}
    <circle cx="8" cy="8" r="7.1" strokeWidth="1" />
    <path d="M5.2 3.9 8.4 5.7 5.2 7.5M10.8 8.5 7.6 10.3l3.2 1.8" strokeWidth="1.35" strokeLinejoin="round" />
  </G>
);

// The "the agent has this" tick. Its own glyph rather than a text ✓ so it can be
// sized and coloured deliberately (accent, via currentColor).
export const AckGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    {/* Heavier than the 1.2 house stroke: this is a small mark that has to read
        at a glance next to a line of text. Set on the path, since G fixes the
        stroke width for every other glyph. */}
    <path d="M3.2 8.6 6.4 11.8 12.8 4.6" strokeWidth="2.1" strokeLinecap="butt" strokeLinejoin="miter" />
  </G>
);

export const BoltGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M8.9 1.6 3.9 8.9h3.2l-1 5.5 5-7.3H7.9l1-5.5z" strokeLinejoin="round" />
  </G>
);

export const SunGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <circle cx="8" cy="8" r="3" />
    <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.14 1.14M11.46 11.46l1.14 1.14M12.6 3.4l-1.14 1.14M4.54 11.46L3.4 12.6" />
  </G>
);

export const MoonGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M13.2 9.6A5.6 5.6 0 1 1 6.4 2.8a4.4 4.4 0 0 0 6.8 6.8z" />
  </G>
);

// Move: an arrow leaving one container for another.
export const MoveGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M2.4 3.9a1 1 0 0 1 1-1h2.2a1 1 0 0 1 .7.3l.6.6h1.9" />
    <path d="M2.4 3.9v7.3a1 1 0 0 0 1 1h3.1" />
    <path d="M9.1 6.2h4.5M11.5 4.1l2.1 2.1-2.1 2.1" />
    <path d="M13.6 8.9v2.3a1 1 0 0 1-1 1H9.4" />
  </G>
);

export const TrashGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M3 4.5h10M6.4 4.4v-1a1 1 0 0 1 1-1h1.2a1 1 0 0 1 1 1v1" />
    <path d="M4.4 4.6l.55 8a1 1 0 0 0 1 .93h4.1a1 1 0 0 0 1-.93l.55-8M6.7 7.2v3.8M9.3 7.2v3.8" />
  </G>
);

export const PencilGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M11.2 2.6l2.2 2.2-7.6 7.6-2.9.7.7-2.9zM9.7 4.1l2.2 2.2" />
  </G>
);

/** The header's search switch: a lens, at the same weight as the close cross. */
export const SearchGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <circle cx="7.1" cy="7.1" r="3.5" />
    <path d="M9.8 9.8 13 13" />
  </G>
);

export const CloseGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
  </G>
);

export const PlayGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M5.6 3.9v8.2L12.4 8z" />
  </G>
);

export const StopGlyph = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 16 16" fill="currentColor">
    <rect x="4.4" y="4.4" width="7.2" height="7.2" rx="1.4" />
  </svg>
);

export const UploadGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M8 10V3.3M5.1 6L8 3.2 10.9 6M3 10.7v1.8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.8" />
  </G>
);

export const UpGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M8 12.8V3.4M4.4 7L8 3.4 11.6 7" />
  </G>
);

// A drawing pin seen from the side: head, shaft, point. `off` strikes it
// through, the way every other "undo this" glyph in the set reads — the same
// mark plus a line, so pinned and unpinned are visibly one control in two
// states rather than two unrelated icons.
export const PinGlyph = ({ className, off = false }: { className?: string; off?: boolean }) => (
  <G className={className}>
    <path d="M6.1 2.2h3.8M6.9 2.2v3.6L5 8.1v1.1h6V8.1L9.1 5.8V2.2" />
    <path d="M8 9.2v4.6" />
    {off && <path d="M2.6 2.6l10.8 10.8" />}
  </G>
);

export const BackGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M12.8 8H3.4M7 4.4 3.4 8 7 11.6" />
  </G>
);

export const DownloadGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M8 2.6v6.7M5.1 6.4 8 9.3l2.9-2.9M3 10.7v1.8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.8" />
  </G>
);

// File-kind glyphs: same 16px pen as FileGlyph, so a mixed listing reads as one
// set rather than a sticker collection.
export const ImageGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <rect x="2" y="3.2" width="12" height="9.6" rx="1" />
    <circle cx="5.9" cy="6.6" r="1.1" />
    <path d="M2.2 11.4l3.1-2.7 2.3 2 2.3-2.4 3.9 3.6" />
  </G>
);

export const CodeGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M5.6 5.4 2.6 8l3 2.6M10.4 5.4 13.4 8l-3 2.6M9.1 3.6 7 12.4" />
  </G>
);

export const DocGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M4 1.75h5L12.25 5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.75a1 1 0 0 1 1-1z" />
    <path d="M8.75 1.9V5.25h3.35M5.3 8h5.4M5.3 10.4h3.6" />
  </G>
);

export const GlobeGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M1.9 8h12.2M8 1.8c1.7 1.8 2.6 3.9 2.6 6.2S9.7 12.4 8 14.2C6.3 12.4 5.4 10.3 5.4 8S6.3 3.6 8 1.8z" />
  </G>
);

export const RefreshGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    {/* The arc ends at 12 o'clock and the head points along it, clockwise. The
        old head sat at 1 o'clock across the tangent, which drew a hook rather
        than an arrow. */}
    <path d="M13.2 8A5.2 5.2 0 1 1 8 2.8" />
    <path d="M5.8 0.9L8 2.8 5.9 4.9" />
  </G>
);

// "Not updatable here": the refresh arc with a slash through it. Deliberately
// NOT an (i) — the row already ends with one of those for missing credentials,
// and two info icons on one line meaning different things is worse than none.
// Same glyph as the update control, struck out, so the column reads as one
// question: can this row be updated in place?
export const RefreshOffGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M13.2 8A5.2 5.2 0 1 1 8 2.8" />
    <path d="M5.8 0.9L8 2.8 5.9 4.9" />
    <path d="M2.6 2.6l10.8 10.8" />
  </G>
);

// Create: the folder/file glyphs above with a plus where the corner is free.
export const FolderPlusGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1a1 1 0 0 1 .7.3l.9.9h5.1a1 1 0 0 1 1 1v1.2" />
    <path d="M1.75 4.25v8.3a1 1 0 0 0 1 1h5.4" />
    <path d="M11.6 9.1v4.6M9.3 11.4h4.6" />
  </G>
);

export const FilePlusGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M9 1.75H4a1 1 0 0 0-1 1v10.5a1 1 0 0 0 1 1h4.1" />
    <path d="M9 1.75L12.25 5v2.5" />
    <path d="M8.75 1.9V5.25h3.35" />
    <path d="M11.6 8.6v4.6M9.3 10.9h4.6" />
  </G>
);


export const PulseGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M1.5 8.2h2.8l1.6-4.4 3.4 8.4 1.7-4h3.5" />
  </G>
);

// Overview: four panes at a glance — what the page literally is.
export const GridGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="0.8" fill="currentColor" />
    <rect x="9" y="2.2" width="4.8" height="4.8" rx="0.8" />
    <rect x="2.2" y="9" width="4.8" height="4.8" rx="0.8" />
    <rect x="9" y="9" width="4.8" height="4.8" rx="0.8" fill="currentColor" />
  </G>
);

// Overview order: lines stepping down, longest first — a list that is ranked.
export const SortGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M2.6 4h10.8M2.6 8h7.2M2.6 12h3.6" />
  </G>
);

export const PlusGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </G>
);

export const AM_MARK_ICON = {
  viewBox: '0 0 28 24',
  d: 'M0 0H28V24H24V4H20V24H16V4H12V24H8V14H4V24H0ZM4 4H8V10H4Z',
};

// The AM ligature: rectangular A and M sharing their middle stroke under one
// continuous roof. One 4-unit stroke, 4-unit counters.
export const AmMark = ({ className }: { className?: string }) => (
  <svg className={className} viewBox={AM_MARK_ICON.viewBox} fill="currentColor" aria-label="Agent Manager">
    <path fillRule="evenodd" d={AM_MARK_ICON.d} />
  </svg>
);

export const KeyGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <circle cx="5.4" cy="5.4" r="2.9" />
    <path d="M7.5 7.5l5 5M11 11l1.4-1.4M9.4 9.4l1.4-1.4" />
  </G>
);

export const BellGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M4 11.2V7.2a4 4 0 0 1 8 0v4M2.8 11.2h10.4M6.6 13.4a1.6 1.6 0 0 0 2.8 0" />
  </G>
);

// Hiding a group from the Overview, and the button that shows it again.
export const EyeGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M1.4 8S3.8 3.8 8 3.8 14.6 8 14.6 8 12.2 12.2 8 12.2 1.4 8 1.4 8Z" />
    <circle cx="8" cy="8" r="2.1" />
  </G>
);

export const EyeOffGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M6.3 4.2A6.6 6.6 0 0 1 8 4c4.2 0 6.6 4 6.6 4a12 12 0 0 1-2 2.4M4 5.3A12.4 12.4 0 0 0 1.4 8S3.8 12 8 12a6.9 6.9 0 0 0 2.1-.3" />
    <path d="M6.6 6.7a2.1 2.1 0 0 0 2.9 2.9M2.6 2.6l10.8 10.8" />
  </G>
);

export const BarsGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M2 14h12M4.5 11.5V8M8 11.5V3.5M11.5 11.5V6" />
  </G>
);
export const InfoGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M8 7.4v3.4" />
    <circle cx="8" cy="5.1" r="0.4" fill="currentColor" stroke="none" />
  </G>
);

export const LockGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M5.4 7V5.1a2.6 2.6 0 0 1 5.2 0V7" />
    <rect x="3.4" y="7" width="9.2" height="6.4" rx="1.2" />
  </G>
);

export const ShareGlyph = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
    <line x1="8.6" y1="10.5" x2="15.4" y2="6.5" /><line x1="8.6" y1="13.5" x2="15.4" y2="17.5" />
  </svg>
);

// A conversation branching into its next agent: used for trace handover.
export const HandoverGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <path d="M3 3.2v3.1A2.7 2.7 0 0 0 5.7 9h6.4" />
    <path d="M8.9 5.8 12.1 9l-3.2 3.2" />
  </G>
);

// Send: an upward arrow with a little more weight than the rest of the set —
// it sits alone on a filled button, where 1.2px reads as thin.
export const SendGlyph = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.9" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    <path d="M8 12.8V3.6" />
    <path d="M4.1 7.4 8 3.4l3.9 4" />
  </svg>
);

// Msgboard's real geometric speech-bubble mark (matches dashboard.html favicon).
export const BoardGlyph = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path fillRule="evenodd" d="M2 3h20v13H10.5L6 20.5V16H2V3zm4 4v2h12V7H6zm0 4v2h8v-2H6z" />
  </svg>
);

export const TerminalGlyph = ({ className }: { className?: string }) => (
  <G className={className}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.6" />
    <path d="M4.6 6.2 7 8 4.6 9.8M8.4 9.8h3" />
  </G>
);
