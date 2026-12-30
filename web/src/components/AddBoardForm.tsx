import { useState } from 'react';
import * as api from '../api';
import { parseBoardInput, type PendingBoardSignIn } from '../lib/boardLink';

export default function AddBoardForm({ onAdded, onBusyChange, onSettings }: {
  onAdded: (req: Omit<PendingBoardSignIn, 'seq'>) => void;
  onBusyChange?: (busy: boolean) => void;
  onSettings?: () => void;
}) {
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = parseBoardInput(address);
  // Follow address edits until the user chooses their own label.
  const name = label ?? (parsed.ok ? parsed.suggestedName.slice(0, 60) : '');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if ('error' in parsed) { setError(parsed.error); return; }
    if (/[?&]invite=/i.test(name)) {
      setError('Paste the sign-in link in the address field.');
      return;
    }
    setError(null);
    setBusy(true);
    onBusyChange?.(true);
    try {
      // Only the clean address leaves this browser. Use the server's canonical
      // URL to direct an optional one-time invite to the newly opened board.
      const board = await api.addBoard(name.trim(), parsed.cleanUrl);
      setAddress('');
      setLabel(null);
      onAdded({ boardId: board.id, cleanUrl: board.url, code: parsed.inviteCode });
    } catch (err) {
      setError((err as Error).message || 'Could not add the board.');
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  return (
    <form className="board-add-form" onSubmit={submit}>
      <p className="s-help">Enter a Hugging Face Space (<code>owner/name</code>) or board URL. You’ll sign in on the new tab.</p>
      <div className="board-add-fields">
        <label>
          Space or URL
          <input
            type="text" autoFocus={!!onSettings} required disabled={busy}
            autoCapitalize="none" autoComplete="off" spellCheck={false}
            placeholder="HuggingFaceSwarms/msgboard or https://..."
            value={address}
            onChange={(e) => { setAddress(e.target.value); setError(null); }}
          />
        </label>
        <label>
          <span>Label <span className="board-add-optional">(optional)</span></span>
          <input
            type="text" placeholder="Team" maxLength={60} disabled={busy} value={name}
            onChange={(e) => { setLabel(e.target.value); setError(null); }}
          />
        </label>
      </div>
      {error && <div className="board-err" role="alert">{error}</div>}
      <div className="am-add-board-foot">
        {onSettings && <button type="button" disabled={busy} className="am-drawer-link-btn" onClick={onSettings}>Board settings →</button>}
        <button type="submit" className="btn-primary" disabled={busy || !address.trim()}>
          {busy ? 'Adding…' : 'Add board'}
        </button>
      </div>
    </form>
  );
}
