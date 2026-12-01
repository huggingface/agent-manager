import type { Cli } from '../types';

export type CliNotice = { label: string; note: string };

// The one deprecation notice, for an existing session of a CLI that takes no new
// ones (server/src/config.js `deprecated`). The sentence comes from the server
// catalog, so every place says the same thing and nothing here names a CLI.
export const deprecationNote = (cli?: Cli | null) => (cli?.deprecated && cli.deprecationNote) || null;

// Notice for an existing session whose CLI is either deprecated or has been
// removed from the catalog altogether. Returns null before the catalog loads.
export const cliNotice = (cliId: string, clis: Cli[]): CliNotice | null => {
  if (!clis.length) return null;
  const def = clis.find((c) => c.id === cliId);
  if (def) {
    const note = deprecationNote(def);
    return note ? { label: 'deprecated', note } : null;
  }
  return {
    label: 'removed',
    note: `CLI '${cliId}' is no longer supported on this Space. Inspect its workspace files or archive/delete this session.`,
  };
};

/** A tag beside a name, with the note as its tooltip; or, as a `banner`, the note on a slim line under a pane's header. */
export default function DeprecatedNotice({ note, label = 'deprecated', banner }: { note?: string | null; label?: string; banner?: boolean }) {
  return note ? <span className={banner ? 'deprecated-banner' : 'deprecated-tag'} title={note}>{banner ? note : label}</span> : null;
}
