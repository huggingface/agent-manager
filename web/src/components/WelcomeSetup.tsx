import { useState } from 'react';
import type { Cli } from '../types';
import { KeyGlyph, LockGlyph, PlusGlyph } from './icons';
import StateLogo from './StateLogo';

// First-run SETUP: which agents can actually run, and the least a person has to
// do to make one answer them. The tour next door explains what the product is.
//
// Everything is live. `ready` is the same signal behind the mark in the sidebar
// and Settings (isConfigured in server/src/config.js); `secrets` and `signIn`
// come from the same catalog, so this cannot drift from what the app will do.
//
// The rule for every line here is that a reader can carry it out from where the
// button leaves them. An earlier draft said "open a session and run `claude
// auth login` in the pane" — but a Claude session's pane runs Claude, so that
// text would have gone to the model as a prompt. Each agent below says only
// what opening its session actually requires, which for the two that work is
// nothing, or one choice.

/** Which agents are worth offering: real CLIs, present in this image, not deprecated. */
export const setupCandidates = (clis: Cli[]) =>
  clis.filter((c) => c.available && !c.deprecated && (c.secrets?.length || c.signIn));

export const configuredCount = (clis: Cli[]) => setupCandidates(clis).filter((c) => c.ready).length;

/**
 * Should closing this window be remembered, or should it come back next load?
 *
 * It comes back only while there is both nothing working AND something here to
 * act on. The second half matters outside a Space: with no agent CLIs installed
 * there are no rows, so a window that kept reopening would offer nothing and
 * could never be got rid of — worse than not showing it. There it says how to
 * install one and then takes no for an answer; Settings reopens it.
 */
export const keepOffering = (clis: Cli[]) => {
  const candidates = setupCandidates(clis);
  return candidates.length > 0 && candidates.every((c) => !c.ready);
};

export default function WelcomeSetup({
  clis, spaceId, presentSecrets, bucketUnverified, onStartSession, onTour, onClose,
}: {
  clis: Cli[];
  spaceId: string | null;
  /** Secret names already injected into this Space, from /api/info. */
  presentSecrets: string[];
  /** The Space is private but its bucket could not be verified as private. */
  bucketUnverified: boolean;
  onStartSession: (cli: string) => void;
  onTour: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (text: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(text);
      window.setTimeout(() => setCopied((c) => (c === text ? null : c)), 1400);
    }, () => {});
  };
  const agents = setupCandidates(clis);
  const ready = agents.filter((c) => c.ready);
  const have = new Set(presentSecrets);
  // The Space's own settings page, built rather than described.
  // No SPACE_ID means this is not a Space: a local or self-hosted install.
  // Only the SECRET route differs — a Space keeps them in its settings, a local
  // install reads the environment the server was started in. Signing in through
  // a session works identically in both, so nothing about it is gated here.
  const local = !spaceId;
  const settingsUrl = spaceId ? `https://huggingface.co/spaces/${spaceId}/settings` : null;
  const startable = agents.filter((c) => c.ready || c.signIn);
  const needKey = agents.filter((c) => !c.ready && !c.signIn);
  const anySignIn = agents.some((c) => !c.ready && c.signIn);
  const anyKeyOnly = agents.some((c) => !c.ready && !c.signIn && c.secrets?.length);

  return (
    <>
      <div className="welcome-head">
        <span className="welcome-mark"><PlusGlyph /></span>
        <div>
          <h2 id="welcome-title">Connect your first agent</h2>
          <p>
            {!agents.length
              ? <>This install has no agents yet. One command adds them.</>
              : ready.length
                ? <><b>{ready.length} of {agents.length}</b> ready. Start one, or set up another below.</>
                : <>Nothing is signed in yet. Pick an agent — whichever route you use, it persists across restarts.</>}
          </p>
        </div>
      </div>

      {bucketUnverified && (
        <div className="setup-warn" role="status">
          <span className="setup-warn-ico"><LockGlyph /></span>
          <div>
            <b>Check this Space is private before signing in.</b> Agent Manager has no login of its
            own, so anyone who can open this Space can use the credentials you add here. Its storage
            bucket could not be verified as private.
          </div>
        </div>
      )}

      {/* Said once, not once per agent. */}
      {(anySignIn || anyKeyOnly) && (
        <div className="setup-how">
          {anySignIn && (
            <p>
              <b>Open a session</b> and the agent walks you through signing in — it shows a link to
              open and a code to bring back, because the machine it runs on has no browser of its own.
            </p>
          )}
          {anyKeyOnly && (local ? (
            <p>
              <b>Or use an API key.</b> Set it in the environment Agent Manager runs in — an
              <span className="mono"> export</span> in the service's unit or shell — then restart
              it. Keys are read at startup.
            </p>
          ) : (
            <p>
              <b>Or use an API key.</b> Add it as a Space <b>secret</b>; that <b>restarts the
              Space</b>, and your files, logins and history are on the bucket and survive it.
            </p>
          ))}
        </div>
      )}

      {/* Nothing is installed in this image. On a Space that cannot happen —
          the container builds the CLIs in — so this is the local case, and the
          only useful thing to say is how to get one. An empty list under "pick
          an agent" is the bug this replaces. */}
      {!agents.length && (
        <div className="setup-row setup-empty">
          <span className="setup-name">No agent CLIs are installed yet</span>
          <p className="setup-note">
            Agent Manager runs the agents' own command-line tools, and outside the container image
            they are not installed for you. From the checkout:
          </p>
          <div className="setup-cmd">
            <code className="mono">./scripts/install-local-clis.sh</code>
            <button className="mini-btn" onClick={() => copy('./scripts/install-local-clis.sh')}>
              {copied === './scripts/install-local-clis.sh' ? 'copied' : 'copy'}
            </button>
          </div>
          <p className="setup-note">
            Put that prefix's <span className="mono">bin</span> on the server's{' '}
            <span className="mono">PATH</span> and restart it — availability is read once at
            startup. <b>Run the source locally</b> in{' '}
            <span className="mono">docs/development.md</span> has the whole list.
          </p>
        </div>
      )}

      {/* Every row has the same three parts: which agent, one line on what it
          needs, and one button of one width. Agents a session can start right
          now come first; the ones that need a key before anything works fold
          away under one line, so the window fits without scrolling. */}
      <div className="setup-list">
        {startable.map((c) => {
          const held = (c.secrets || []).filter((k) => have.has(k));
          return (
            <div key={c.id} className={`setup-row${c.ready ? ' ok' : ''}`}>
              <span className="setup-logo">
                <StateLogo cli={c.id} state={c.ready ? 'idle' : 'stopped'} size={16} tint={c.color} />
              </span>
              <div className="setup-text">
                <span className="setup-name">{c.label}</span>
                <span className="setup-note">
                  {c.ready
                    ? (held.length ? <>Ready, via the <span className="mono">{held[0]}</span> secret</> : <>Ready, signed in</>)
                    : (c.signIn?.note || <>Sign in when the session opens: it shows a link, and a code to paste back.</>)}
                </span>
              </div>
              <button className="btn-primary setup-go" onClick={() => onStartSession(c.id)}>Start session</button>
            </div>
          );
        })}
      </div>
      {needKey.length > 0 && (
        <details className="setup-more" open={!startable.length}>
          <summary>{needKey.length} more {needKey.length === 1 ? 'agent needs' : 'agents need'} an API key</summary>
          <div className="setup-list">
            {needKey.map((c) => (
              <div key={c.id} className="setup-row">
                <span className="setup-logo"><StateLogo cli={c.id} state="stopped" size={16} tint={c.color} /></span>
                <div className="setup-text">
                  <span className="setup-name">{c.label}</span>
                  <span className="setup-note">
                    <KeyGlyph /> Needs a key:{' '}
                    {(c.secrets || []).map((k, i) => (
                      <span key={k}>{i ? ' / ' : ''}<span className={`mono${have.has(k) ? ' setup-have' : ''}`}>{k}</span></span>
                    ))}
                  </span>
                </div>
                {settingsUrl ? (
                  <a className="btn-ghost setup-go" href={settingsUrl} target="_blank" rel="noreferrer">Add a secret ↗</a>
                ) : (
                  // Local: there is no settings page to send them to, so the
                  // action is the line they have to add themselves.
                  <button className="btn-ghost setup-go" onClick={() => copy(`export ${(c.secrets || [])[0]}=…`)}>
                    {copied === `export ${(c.secrets || [])[0]}=…` ? 'Copied' : 'Copy export line'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      <div className="welcome-foot">
        <button className="btn-ghost" onClick={onTour}>What else can it do? →</button>
        <button className="btn-primary" onClick={onClose}>{ready.length ? 'Done' : 'Skip for now'}</button>
      </div>
    </>
  );
}
