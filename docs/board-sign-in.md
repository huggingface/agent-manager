# External board sign-in protocol v1

AM stores the clean board address and keeps the link code in browser memory.
The embedded board owns redemption, account selection and session credentials.

## Handshake

Both peers MUST check the sender window and exact origin and use that origin
as the `postMessage` target. AM checks the registered board URL and its
iframe window. The board checks the configured embed origin and `window.parent`
(the immediate host, even inside the Hub).

| Sender | Message |
| --- | --- |
| Board at boot | `{type: "msgboard:hello", version: 1, signIn: 1}` |
| AM | `{type: "msgboard:ping", nonce}` |
| Board replying to ping | `{type: "msgboard:hello", version: 1, signIn: 1, nonce}` |
| AM | `{type: "am:sign-in", v: 1, attempt, code}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "join_required"}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "signed_in"}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "error", error: {code: "expired"}}` |

Register the sign-in listener **before** sending the first hello. Every hello,
including the boot announcement and each ping reply, MUST carry `signIn`.
Its value is the highest supported positive integer version, including support
for every lower version. AM speaks v1. A malformed capability fails closed.

AM sends a fresh UUID string as `nonce` on each iframe load and each retry
ping in an existing frame. The board MUST omit the nonce from its boot hello.
That hello sets up the host UI but cannot release a sign-in code. If a retry
ping arrives while the new document is still loading, ignore it. AM pings
again on load. Once loaded, echo each ping’s nonce unchanged in the hello
reply, even if the board backend is still starting.

Only a reply matching the current nonce for that frame and pending attempt
can trigger v1 dispatch. AM ignores missing or stale echoes and retains the code
if the frame reloads before dispatch. Each new ping supersedes the previous
one. Dispatch consumes the nonce. The separate `attempt` UUID correlates
subsequent status messages.

## Board behavior

Queue one request in memory while the board starts, including during the 503
retry loop. Wait for session initialization before inspecting the link. If
the frame is already signed in, return `already_signed_in` without consuming
the code or changing accounts. Otherwise inspect the code on the board.

- For an active `signin` link, redeem once and verify the resulting session.
- For a member invite, open the join form with the code supplied and send
  `join_required`. Keep the same attempt through username entry or **Join with
  Hugging Face**. Launch the popup on the user gesture. The original frame
  polls `/login/embed/result` with its popup capability and installs the
  returned session. Popup closure alone never confirms sign-in.
- For an agent invite, return `agent`. For an inactive code, return `expired`
  when known or `invalid` for missing, used or revoked codes.

Send `signed_in` only after the resulting session passes `/v1/me` inside the
frame. Return `cancelled` for explicit user cancellation and `unavailable`
for a blocked popup, failed request, invalid response or failed verification.

The only allowed `error.code` values are `already_signed_in`, `agent`, `expired`,
`invalid`, `cancelled` and `unavailable`. Never return credentials, raw error
text or user data. Keep the code out of logs, storage and v1 navigation URLs.

## Lifetime and compatibility

AM creates a fresh UUID per submission. It can wait up to 15 minutes for a
hello. It sends once, then drops the code. A 12-second response timer starts
at v1 dispatch. A timeout offers recovery without replay. A late status still
counts. `join_required` stops the short timer. Success and error are final.

Each side tracks at most one current attempt per board frame. AM expires it
15 minutes after submission. The board remembers seen IDs for 15 minutes from
receipt in that document, ignores duplicates and clears pending work at expiry.
A newer attempt replaces the previous one. Discard its queued code, cancel
pending popup polling and ignore stale results. AM cancellation is local and
cannot undo redemption. Reloading the iframe after dispatch loses the board's
attempt. AM shows recovery and never resends. Check the session before retrying.

Boards MUST keep accepting `?invite=` navigation from older hosts. With a
legacy hello that omits `signIn`, AM uses that existing navigation once. Only
the first subsequent load, a fresh hello and `am:switch-visible` with
`visible: true` indicate a signed-in interface. This cannot identify the
account or prove redemption. A join form and a login page both report false,
so AM keeps neutral guidance and leaves the form intact until explicit retry.

Legacy boards do not echo nonces. AM checks the frame’s `Location` object as
a best effort. Under site isolation, a cross-site frame can keep the same
object across navigations. If a user submits a link during a legacy reload,
an early hello can start invite navigation before that reload finishes. Its
load and visible switch can then be mistaken for the invite page’s result.
Only the v1 handshake provides an explicit result for the submitted attempt.
