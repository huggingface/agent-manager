# External board sign-in protocol v1

AM saves the clean board address. The browser handles the invite code. The
board decides whether the user needs to join or can sign in directly.

Both peers must check the exact sender origin and window and use that origin
as the `postMessage` target. AM checks the registered board URL and its iframe.
The board checks its configured embed origin and `window.parent` (the immediate
host, even inside the Hub). Never broadcast, log or persist the code.

| Sender | Message |
| --- | --- |
| AM | `{type: "msgboard:ping"}` |
| Board | `{type: "msgboard:hello", version: 1, signIn: 1}` |
| AM | `{type: "am:sign-in", v: 1, attempt, code}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "join_required"}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "signed_in"}` |
| Board | `{type: "msgboard:sign-in", v: 1, attempt, status: "error", error: {code: "expired"}}` |

Advertise `signIn: 1` on **every** hello, including replies to pings, once
the receiver is ready. AM sends the code once with a fresh UUID string.
Deduplicate by attempt. Keep the code in memory until needed for the board's
own request. For a first-time invite, open the join form with the invite
already supplied and report `join_required`. Continue with the same attempt
after joining. Report `signed_in` only after verifying the resulting session
in the frame with `/v1/me`. Return only a short machine-readable error code
on failure. Never return credentials, user data or raw error text.

AM shows recovery actions on error or after 12 seconds without a status.
A join in progress can continue. A late reply can settle a dispatched attempt
until cancellation, replacement or expiry at 15 minutes. AM discards the code
on dispatch or when it stops waiting, and never retries automatically.
Cancelling locally cannot undo a redemption already in progress.

A v1 hello with no `signIn` capability selects the existing legacy navigation
with the invite in the board query. AM requires another load, hello and
`am:switch-visible` with `visible: true`. This indicates a signed-in UI only.
It cannot prove which account or code succeeded. Silence never triggers a
navigation.
