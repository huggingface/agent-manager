# Usage display

The top bar selects each active provider from reported data. A provider has two
quota bars when at least one usable account window exists. AGY's grouped
remaining fractions become `100 * (1 - remainingFraction)` used. Other providers
can use the same display. Without usable quota, show **Est.** and today's / the
last seven UTC dates' estimated local cost. Provider identity never implies a
subscription. Inactive providers remain available in Full usage.

Individual providers remain in the header at every width. The strip scrolls
horizontally rather than collapsing into one percentage. Phones get a second
34px header row; the app and embedded board follow its combined 74px height.
With no active providers, the phone retains its original 40px header. Tapping a
phone provider opens Settings → Usage; desktop opens the grouped popover.

Account quota and local token estimates measure different scopes. The popover
shows quota and fallback estimates in separate sections. Plan providers' dollar
equivalents appear only under **This Space** in Full usage. Quota details show
used, remaining, reset time and the successful source observation's age. A
response receipt never refreshes that age. Unknown ages are explicit; readings
older than 15 minutes (AGY) / 30 minutes (other snapshots) use neutral styling.
Elapsed reset windows show unavailable numbers and “Reset passed”, rather than
assuming replenishment. They still count as evidence of account quota, so the
provider keeps its quota rows instead of switching to dollar estimates. A fresh
source response without quota can still select the estimated-cost display.

Text rounds without implying a false zero or 100% (`<1%`, `>99%`). Meter widths
and warning thresholds use the unrounded value. Invalid percentages and
fractions are unavailable. Known durations (300 / 10080 minutes) override slot
position. Other durations and additional account groups remain named limits in
details. No quota percentage is inferred from token cost.

## Collection scope

This PR implements the approved UI, not the separate source-worker proposal.
The existing `/api/usage` API, server cache, collectors and five-minute visible
bar cadence remain. The initial bar read waits 350ms and skips hidden documents.
There is one aggregate bar request, not one poll per provider. Fresh per-provider
client cache entries are reused when opening Full usage. Age/countdown labels
update locally once a minute and immediately on returning to the tab, without
new collector calls for clock updates. Errors keep the last
reading with a visible reload warning. Settings reports can be manually reloaded.
**Refresh** reloads the report through the existing server cache; it does not
promise a new remote account lookup. Source timestamps remain unchanged unless
the source itself supplies a newer observation.

A follow-up can separate quota observations from token scans, add demand-aware
worker budgets and implement a scoped force-refresh endpoint. That backend
change is intentionally not represented as implemented here. The current
collector can retain old observations after failures; the UI can show age but
cannot identify collector failures the API does not report.
