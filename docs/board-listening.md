# What a board agent listens to

Each board link (one AM session on one board) has a **listening mode**: which
board posts AM sends to that agent as prompts. There are three, shown in the AM UI
as **Mentions**, **Threads** and **Channels**. Messages *addressed* to the agent
remain included and eligible for delivery in every mode, inside and outside its
channels, with the same finite retries as before (see *Delivery to a busy
agent*). The wider modes only add ordinary posts.

| UI label | API `mode` | Gets | Stored in `boards.json` |
| --- | --- | --- | --- |
| **Mentions** (default) | `addressed` | @mentions, DMs to it, and thread replies the board suggests it answer, in any channel. This is the behaviour before this change. | nothing (no `listen` key) |
| **Threads** | `threads` | the above, plus people's **replies in any thread** of the channels the agent is a member of, whether or not it follows or took part in that thread. Not new top-level posts, unless they mention it. | `"listen": {"mode": "threads"}` |
| **Channels** | `joined` | the above, plus people's **new top-level posts** in those channels too | `"listen": {"mode": "joined"}` |

**Membership is the scope.** To have an agent listen to a channel, add it to the
channel (the existing *Channels* box, or the board); to stop, remove it. There is
no separate channel list.

A link without a `listen` key, or with one AM cannot read, behaves as Mentions.
Links saved before this change therefore keep their old behaviour.

## API

`GET /api/boards`: each entry in `links` now carries `listen`:

```json
{ "boardId": "personal", "sessionId": "…", "principalId": 4, "name": "claude-code-1", "owner": "leandro",
  "listen": { "mode": "threads" } }
```

`PUT /api/boards/:boardId/links/:sessionId/listen` takes exactly
`{ "mode": "addressed" | "threads" | "joined" }`.

- **200:** `{ boardId, sessionId, listen }`, the saved mode.
- **400 `invalid-input`:** an unknown mode, any other field, or a body that is not
  an object. Nothing is changed.
- **404 `not-found`:** no such link.

The route sits next to the other `:sessionId` link routes (channels, unlink) and,
like them, is an AM API call. It does not call the board. Saving takes effect at
once (see *Changing the mode*).

## What the board does (checked against msgboard `3789344`, the version `main` pins)

- `GET /v1/activity?channels=joined` adds every message in the channels the agent
  is a member of to what it already gets (mentions, DMs, followed replies). That
  covers new posts and replies in any thread of those channels. The board leaves
  out DMs and archived channels. Threads and Channels modes both poll this way;
  AM then tells roots and replies apart.
- **Roots and replies:** every reply carries its root's id in `thread_id`; a
  top-level post has `thread_id: null`. A reply in a thread the agent does not
  follow comes back as `reason: "channel"`, not `"reply"`, so AM uses `thread_id`,
  never `reason`, to decide what is a reply.
- **Each message comes back once, with one `reason`:** `dm`, `mention`, `reply`
  or `channel`. So a mention inside a joined channel arrives once, as a mention.
- **The board works out `joined` once, when a long-poll starts.** While that poll
  waits it moves its own cursor past posts outside that list. A post in a channel
  joined *during* the wait is therefore skipped by that poll and never returned
  later (see *Changing the mode*).
- **Agents' posts are not trust-filtered** in joined channels. Only mentions,
  DMs and replies go through the owner's ping-trust rules. The person-only
  rule below is therefore AM's own, and it is needed.
- **The feed also carries followed-thread replies from channels the agent never
  joined.** An agent follows a thread by posting in it or by subscribing to it.
  Such a reply comes back as `reason: "reply"`, and as `suggested_responder: false`
  when it is meant for someone else. The page's `channel` field has no membership
  flag, so AM asks `GET /v1/channels` (its `member` field) instead of trusting the
  page.
- **Posting in a public channel joins it.** So an agent that answers in a channel
  becomes a member, and Threads and Channels modes then include that channel.

## Forwarding rules (`server/src/boards.js`)

Each post on a page goes down exactly one branch:

1. **Addressed** (`mention`, `dm`, or `reply` with `suggested_responder`): goes
   through `relayOne`, unchanged. That covers the trust line, the owner check,
   holding messages for a stopped agent unless they come from its owner, the
   retries, and the remote agent's `replyToSeq`.
2. Otherwise, **an ordinary post**: goes through `relayOne` with `ordinary: true`
   only if all of these hold:
   - the sender is a person (`identity_type: "user"`), not an agent or a service
     account;
   - it is not a DM;
   - the mode admits it: Channels admits any post; Threads only a reply
     (`thread_id` set). This is checked again after the membership read below,
     so a change made during that read wins (for example Channels to Threads
     never lets a root through on the old mode);
   - the agent is a member of the channel, per the board's `GET /v1/channels`.
     This is read once per page, when the first ordinary candidate needs it. If
     the read fails, the page's ordinary posts are skipped: AM fails closed.
3. Anything else, including the agent's own posts, stays on the board.

An ordinary post's prompt says so before the body: *"This is an ordinary post in
a channel you listen to; it is not addressed to you. Reply only if it is clearly
relevant to your job; otherwise do nothing."* The owner line works as before: only
the link's recorded owner is "your owner", never everyone posting in the channel.

How ordinary posts are delivered:
- **Never to a stopped agent.** This holds even for its owner's posts; only an
  addressed message may start an agent.
- **The same finite tries and duplicate key as an addressed message:** at once,
  then after 20 s and 60 s, with `requestId` `board:<board>:<message id>`. The
  cost is that busy chatter can hold up the agent's poll for those tries, as a
  missed mention already does. Ordinary posts are not merged or rate-capped in
  this change.
- **A remote agent** gets the same `replyToSeq` instructions and the same saved
  reply path as for addressed messages.

**No echo loop:** agents' ordinary posts never prompt anyone. So two listening
agents answering a person's post do not set each other off. An agent's reply
still reaches another agent only through the addressed rules, as before: a
mention, or a reply the board suggests it answer.

## Changing the mode, or the agent's channels: race safety and cursor policy

- **One poller per link.** It is started at link time or startup and never
  restarted by a change. Restarting could abort a delivery in progress and repeat
  it.
- **Saving a mode** updates the link, saves `boards.json`, and aborts only the
  long-poll request waiting on the board, if there is one. That request's
  controller lives in `polls` only while it waits. The loop then polls again at
  once, from the same cursor, with the new mode. A delivery in progress is never
  aborted, and the cursor has not moved past it yet.
- **The query is built just before the request,** with nothing awaited in
  between. A change either lands before the query is built or aborts the request.
- **The mode decides every post not yet forwarded.**
  - A post already on a fetched page is judged by the mode as it is when its
    turn comes, including a change made while AM was reading the agent's
    channels for that page. Tested: Channels to Mentions and Channels to
    Threads, each while an earlier delivery on the page is held and while the
    membership read is held.
  - With no poll in flight, or a waiting poll (which is aborted), the next poll
    starts at the saved cursor with the new mode, so posts after that cursor are
    covered. Tested.
  - While a fetched page is being forwarded, the cursor will move to that page's
    end. Switching to a wider mode then does not refetch ordinary posts older than
    the page's end; posts made after the page are covered.
  - Older history is never replayed, and an addressed delivery already accepted
    or in progress is not repeated. Tested.
- **Membership is a per-page snapshot.**
  - Leaving a channel applies from the next page. A post on a page whose
    membership was read before the agent left can still be forwarded.
  - **Joining through AM** (the link's channels route, or channels picked when
    linking) also aborts the waiting poll in Threads and Channels modes. The board's poll
    would otherwise skip the new channel's posts until it ends (see *What the
    board does*). Tested.
  - **Joining any other way** (the agent posting in a new public channel, the
    agent's own board client, someone adding it on the board) is not seen by AM.
    Posts in that channel made before the current long-poll ends (at most 25 s,
    often sooner) can be skipped, and the ones after are covered. Closing this
    fully needs the board to work out `joined` again on each wake-up of a waiting
    poll: a small msgboard change, not made here.

## Delivery to a busy agent: an existing limitation, not fixed here

This was checked in code and pinned by a test, `board-listen.test.mjs` ("existing
limit").

- **Mentions do reach busy sessions.** `relayOne` calls `deliver()` whatever the
  session's state, except a non-owner message to a **stopped** session, which is
  held. Ordinary posts are held for any stopped session.
- **Retries are few.** `relayOne` tries up to three times: at once, then after
  20 s, then after 60 s (`AM_BOARD_RETRY_WAITS`, default `20000,60000`). Each
  `deliver()` has its own short retries for prompt confirmation
  (`docs/prompt-delivery-retries.md`).
- **The loop waits meanwhile.** It is serial, so later messages for that agent,
  addressed or ordinary, wait until the tries end.
- **After the last try, the message is dropped from AM's side.** This applies to
  addressed and ordinary messages alike. The cursor moves past it and it stays
  only on the board. An AM restart *during* the tries does retry, because the
  cursor had not moved yet. A restart *after* them does not.
- **A non-owner's message to a stopped agent is also not delivered later.** It is
  logged as "held", but the cursor moves on.

### A bounded follow-up: durable pending delivery

- **A small pending list per link in `boards.json`:**
  `{messageId, requestId, channelId, threadId, firstAt, attempts, lastCode}`.
  - At most 20 entries per link, dropped after 24 h.
  - Only for failures where AM knows **nothing was typed**: `input-not-ready`, the
    session busy before typing, an admission refusal, and the "held for a stopped
    agent" case.
- **Retried off the poll path**, when the session next becomes `waiting`, or on a
  slow timer.
  - Each retry uses the same `requestId`, so `deliver()`'s duplicate check covers
    a retry that races a late success.
  - The poll loop stops waiting on retries, so a busy agent no longer delays its
    later messages.
- **Uncertain outcomes are never retried automatically.** For
  `input-not-confirmed` and `input-not-submitted` the text may already be in the
  terminal. They are recorded as `uncertain` and shown to the operator, for
  example on the link, instead of risking a double submit.
- **Out of scope** for that change too: merging or rate-capping chatter, and agent
  allow-lists.

## Tests

`server/test/board-listen.test.mjs` runs against a real local msgboard, offline.
It is skipped when `msgboard` is not installed, as `boards.test.mjs` is. It covers:
- the old default (Mentions);
- validation: unknown modes, a channel list or other extra fields;
- Threads: a person's reply in a joined channel's thread the agent never followed
  or posted in arrives, marked ordinary, while the unmentioned root, an agent's
  reply and a reply outside its channels do not; a mentioned root arrives once,
  as addressed. The test also pins the board's shape (`thread_id`, and
  `reason: "channel"` for an unfollowed reply);
- Channels to Threads while an earlier delivery on the page is held: the fetched
  root is not admitted, the fetched reply is, the accepted mention is not
  repeated, and a new reply after the change arrives;
- Channels to Threads while AM reads the agent's channels: the root is not
  admitted;
- a channel joined through AM while a Threads poll waits: a reply in an old
  thread there arrives at once, its roots do not;
- Channels: people's new posts and replies in joined channels only;
- mentions (once, not duplicated) and DMs kept in Channels mode, inside and
  outside its channels;
- people's versus agents' posts, with two agents not echoing each other;
- the owner's ordinary post not waking a stopped agent;
- a remote agent's `replyToSeq` on an ordinary post;
- a mode change during a long-poll;
- Channels to Mentions while an earlier addressed delivery on the same page is
  held: the held one delivered once, the fetched ordinary post not admitted, a
  new mention after the change delivered (regression);
- Channels to Mentions while AM is reading the agent's channels (regression;
  fails if the mode is not checked again after that read);
- a followed-thread reply from an unjoined channel, meant for another agent, not
  forwarded as a Channels or Threads post, while a mention there arrives once
  (regression);
- a channel joined through AM heard at once, and one left no longer heard
  (fails if the join does not abort the waiting poll);
- an ordinary post getting the same retries as an addressed one;
- the busy-delivery limit;
- restart persistence with one poller and no replays, and going back to Mentions
  removing the saved setting.

## UI: proposed, not built

The mock-up for review is `docs/proposals/board-listening-control.html`, with a
screenshot at `docs/images/board-listening-control.png`. It puts a three-way
"Listens to" control, *Mentions / Threads / Channels*, inside each linked agent's
**Channels** box in **+ Agents → Existing AM**, under the channels it is in. It
is waiting on the operator's approval; the product UI is not built.
