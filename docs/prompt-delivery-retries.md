# Prompt delivery: retries with cool-off, and the red "not delivered" mark

`POST /api/agents/:id/prompt` and `POST /api/sessions/:id/input` type a prompt
into a session's terminal. For Claude Code and Codex, AM reads the composer back
and presses Enter only on positive evidence that **this** prompt is in the
**live** composer (`server/src/runner.js`, `submitConfirmed` /
`promptInComposer`). That rule is unchanged. What changed is how long AM keeps
looking before it gives up.

## Why

2026-11-30: after a restart, one agent sent a one-line reminder to 18 sessions,
most of them stopped, so each prompt woke its session. About 15 resumed at once
on a busy box. 14 answered `input-not-confirmed` after 17–42 s and one
`input-not-ready`; the text later showed up on the `❯` line, unsent. A single
wake on a quiet box works. The cause was timing, not detection.

## The schedule

`AM_PROMPT_RETRY_SCHEDULE_MS`: comma-separated ms, default
`1000,5000,10000,20000,60000` (5 retries, 96 s in all). An empty value turns
retries off. A malformed value logs a warning and falls back to the default.

| Failure | What has happened | What AM does now |
| --- | --- | --- |
| `input-not-ready` (a stopped session woken by the prompt did not settle within `AM_INPUT_READY_TIMEOUT_MS`, 30 s) | nothing typed | waits for readiness again, up to each entry longer, then types and confirms as usual |
| `input-not-confirmed` (typed, not seen in the composer within `AM_PASTE_SHOWN_TIMEOUT_MS`, 10 s) | text is in the pty | **does not type again**. Keeps re-reading the composer until each checkpoint; presses Enter the moment `promptInComposer` sees this exact prompt, then confirms the submit as before. If at a checkpoint the line positively shows something else (other text in the composer, a dialog or numbered question, an `input-required` dialog) it stops at once: no Enter, line marked unsent. A screen still repainting (no composer found, an empty composer, a partly painted prompt) counts as "not yet" |
| `input-not-submitted` (Enter pressed, submit not confirmed) | Enter pressed | unchanged: one more Enter only if the screen did not change, never more |

Worst case: about 96 s beyond today's waits.

### The HTTP request stays open

The request answers when the delivery finishes: 200 on success, or the final
409 after the schedule. Nothing new to poll. The server sets no request timeout
(`server.requestTimeout = 0`), and the privacy lock still cancels a delivery
that is waiting for readiness, between retries included. (Once the text is
typed, the re-check runs to its end, as the first 10 s window always has.) A caller with its own client timeout
should allow about two minutes beyond the CLI's usual time to answer.

### A second prompt while one is retrying

It is refused with `409 input-line-busy` ("an earlier prompt to this session is
still being delivered (…)"), never queued for a minute and a half and never
typed onto the same line. Once that delivery fails with `input-not-confirmed`,
the line stays marked unsent, **even if it looks empty**: text typed into a
woken TUI can be painted long after AM stopped watching. The mark lifts when
someone submits the line in the pane, the session restarts, or the operator
dismisses the failed delivery (below).

### Logs

Every retry is logged to the server console with the session id, the attempt,
why, and the result, for example:

```
[input] abc123: prompt not in the composer yet; re-check 2/5, watching for 5000 ms
[input] abc123: re-check 3/5: prompt now in the composer after 9100 ms more; pressing Enter
[input] def456: not ready for input; retry 1/5, waiting up to 1000 ms more
[input] ghi789: prompt not in the composer; re-check 2/5 not attempted: a dialog is on the screen — giving up, no Enter
[input] ghi789: delivery failed — Prompt from board-manager not delivered (input-not-confirmed, 1 retry): the text may be on its input line, unsent
```

The request itself is in the operations log as before, with its final status.

## The red "not delivered" mark

When a delivery finally fails (`input-not-confirmed`, `input-not-submitted` or
`input-not-ready`), the session gets a `deliveryError`:

```json
{
  "code": "input-not-confirmed",
  "from": "board-manager",
  "at": "2026-11-30T10:00:00.000Z",
  "retries": 5,
  "summary": "Prompt from board-manager not delivered (input-not-confirmed, 5 retries): the text may be on its input line, unsent",
  "message": "<the error the request answered with>"
}
```

It is stored on the session, so it is on every session in `GET /api/sessions`,
`/api/tree`, `/api/meta` and on every row in `GET /api/agents`. A sender can
look there to see which sessions need the prompt again. `from` is "the
operator" for a prompt typed in the Overview. A refusal (`input-line-busy`)
answers its caller at once and does not set the mark.

In the UI it reuses the red `blocked` frame that a pending dialog already uses:
the sidebar row (it outranks a stopped agent here), the Overview card and tile,
and the pane header. The reason, sender and time show on hover. The Overview
card also shows them as a line with a **Dismiss** button.

It clears when:
- a later prompt to that session is delivered;
- the operator types anything in its pane;
- the session is stopped, archived, or restarted by an update;
- someone dismisses it: `POST /api/sessions/:id/delivery-error/dismiss` (also
  lifts the pane's unsent-line mark).
