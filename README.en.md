# One-click restart for the desktop app · dsh-desktop-restart

**Adds a "restart" button to DeepSeek Harness Desktop.** One click: the app shuts down and
comes back by itself — sessions still flush to disk, it asks first when you are busy,
and it tells you how it went.

English | [简体中文](README.md)

![Settings page](https://raw.githubusercontent.com/luoshuizhiwei/dsh-desktop-restart/master/docs/images/settings-entries.png)

---

## Why this exists

DSH Desktop ships no restart entry point. Today you have two options:

| What you do now | What it costs |
| --- | --- |
| Close the window, then hunt for the shortcut again | Background processes are easy to miss — the window is gone, the process is not |
| Find it in Task Manager and end it | You must pick the right one of several identically named processes, and ending it too early can tear a session log mid-write |

The more common problem is simpler: **you restart by accident while the AI is working.**
Code generation, tool calls, batch jobs — interrupted means starting over.

This plugin turns "restart" into a button, and closes each of those gaps.

---

## Usage

Four things it actually does:

### 1. Seven entry points, wherever you already are

![Sidebar footer entry](https://raw.githubusercontent.com/luoshuizhiwei/dsh-desktop-restart/master/docs/images/sidebar-footer.png)

| Entry | Where | Interaction |
| --- | --- | --- |
| Sidebar top | Top of the left sidebar entry list | One click opens the restart panel in the main area |
| Sidebar footer | Bottom of the left sidebar, above Settings | Two clicks restart directly |
| Conversation header | Right side of the conversation header | Two clicks restart directly |
| Account menu | First item in the bottom-left avatar menu | Two clicks restart directly |
| Slash command | Type `/restart-desktop` in the composer | Enter restarts |
| Settings → General | A read-only status row | Shows status only, never restarts (off by default) |
| Conversation header · refresh | Right side of the conversation header | Refreshes the plugin status only, does not reload the page (off by default) |

Turn off any entry you do not want in **Settings → Restart desktop app**. Changes apply
immediately — no app restart needed.

### 2. It will not force its way through your work

This is the main difference from a plain `taskkill`. When work is running — a reply being
generated, a tool executing, queued messages, background jobs — a single click does **not**
restart:

1. **First click**: the button turns red, the label becomes "Restart anyway?", and it says
   exactly what will be interrupted.
2. **Second click**: it goes ahead.
3. Or pick **"Wait until idle"**: it watches and fires when the work finishes
   (30 minutes maximum; on timeout it says plainly that no restart happened); the panel clearly separates "Tasks running" from "Queued messages" rather than mislabeling queued-only sessions as actively generating or running tools.

The red warning **expires after 15 seconds** so a stray click cannot restart the app while
you are away (configurable, 5–60 seconds).

> **While the plugin itself is installing or updating, restarts are hard-blocked** —
> ending the process then would corrupt the dependency install. Even `force` will not get
> through. Wait for it to finish (usually a minute or two).

### 3. Sessions always finish writing before it stops

This is the part it refuses to compromise on:

It ends **only the Electron main process**, and **deliberately without `/T`** (no tree kill).
The host child process therefore survives, receives the IPC disconnect, and runs its own
graceful shutdown — so session logs land on disk properly.

`/T` would kill the host too. That is what actually loses data.

> Note: the reply currently being generated is still interrupted and is not resumed
> automatically. **This plugin does not send messages to sessions** — it will not
> continue the conversation or replay tool calls for you.

### 4. You get a receipt afterwards

When the restart completes, the panel tells you three things:

- **How long the downtime was** (from request to the new host being ready)
- **Whether the new instance came up**
- **Whether the port was matched** (it says "port not obtained" rather than inventing one)

![Main panel](https://raw.githubusercontent.com/luoshuizhiwei/dsh-desktop-restart/master/docs/images/panel.png)

The receipt has a stated limit: it proves **the new host loaded this plugin**. It does not
mean every plugin and background job has recovered.

---

## Install

```sh
dsh plugin add @luoshuizhiwei/dsh-desktop-restart
```

After installing or updating, **fully quit and reopen DSH** so the interface and host load the same version. Run a fresh snapshot preview before cleanup. A preview from before the update cannot authorize deletion.

---

## What it guards against

"Can restart" is not "should restart". The app's own quit flow first asks the host what
would be interrupted; this plugin ends the main process directly and therefore bypasses
that check. So it supplies two equivalent guards:

| Guard | Signal | Blocks | Way out |
| --- | --- | --- | --- |
| Work running, or liveness unknown | The `agents` and `jobs` services | Sessions, tool calls, queued messages, background jobs | Normal requests wait; new work during a countdown pauses and asks; an explicit confirmation can still execute |
| Plugin installing/updating | The process recorded in `<profile>/.plugin-manager/run.json` **is alive right now** | Built-in plugin manager, marketplace, any `dsh plugin` operation | **Hard block**, `?force=1` included |

Two details worth calling out:

- **The signal is "is the process alive", not "does a file exist".** `run.json` survives a
  hard kill; keying on file presence would lock the restart button forever.
- **The host decides when work changes.** Re-checked every 5 seconds while waiting, up to
  once per second during a countdown. Only one ask token is created per change, offering
  three choices: keep waiting / restart now / cancel. Keeping waiting recomputes the full
  countdown without extending the original deadline.

---

## Known limitations

Stated limits say more about reliability than a feature list. What it will not do:

- **It will not recover interrupted work.** No resuming conversations, no replaying tool
  calls, no messages delivered to sessions.
- **It will not pass off a guess as "UI downtime".** The panel reports handoff time, not a
  frame-accurate window blackout.
- **It will not kill anything it cannot verify.** Identity mismatch, unreadable process
  table, insufficient permission — it aborts and records why, instead of "probably that
  one, let's try".
- **It deletes no snapshot files** unless you explicitly enable candidate deletion and
  confirm a second time.
- **It does not raise request-header limits** or alter the app's authentication.
- **It does not sit inside the host process waiting for its own restart** — that would kill
  the watcher too. A design choice, learned the hard way.

---

## When something goes wrong

Occasionally a restart does not close out cleanly: the old instance would not exit, the new
one was not confirmed in time, or a disk-cleaning tool / antivirus touched the records. The
panel then states the reason in plain words and keeps a **redacted** diagnostic (no process
paths, command lines or credentials).

| What you see | What it means | What to do |
| --- | --- | --- |
| Result unknown | No receipt arrived; the app may be up | Check the window first; if normal, mark it read |
| Operation record missing | The intermediate record became unreadable | Confirm the window is normal, then "I checked — clear restart state" |
| Record has no start time | The state may be stale | Verify the window recovered; reopen by hand if needed |
| Old instance would not close | The main process did not exit; restart aborted | End that process manually and retry (the reason distinguishes "still running" from "cannot probe") |
| Identity unverifiable | Antivirus blocked the process query | Allow it and retry, or restart by hand |

Two rules that keep this quiet:

- **A successful restart auto-closes earlier "result unknown" notices**, folding them into
  the read section — success is an answer to the earlier doubt; it should not stay in
  warning colours.
- **Diagnostic records are never auto-deleted.** Only read records beyond the retention
  count are reclaimed. Delete the read marker to restore one.

---

## Three small extras

Unrelated to restarting; they ride along. **Each can be turned off.**

### Sign-in data health check

DSH stores a sign-in credential on every launch and never prunes them. Enough of them and
the app can **fail to start**.

Settings shows the last check: how much is used, the 16 KiB default limit, and the count.
**By default it only checks during a restart through this plugin** (when the database is not
busy).

> Sampling and backup open the database **read-only**. **Only "prune old sign-in tokens"
> writes to it** — that step backs up first, then trims redundant `dsh-auth-*` entries down
> to the newest 3; if the backup fails, nothing is deleted that round.

### Leftover temporary-file preview

DSH leaves snapshot copies in the system temp directory when diffing changes; a crash can
strand them.

**By default it scans and previews only, deleting nothing automatically** — there is no reliable way to
tell which copy another instance is still using. Enabling candidate deletion and confirming within
6 seconds deletes verified candidates and removes deleted items from the list immediately so completed
cleanups never appear alongside contradictory "preview only" wording.

### Scheduled restart and scheduled shutdown

Restarting after a long session clears accumulated memory and context; at the end of
the day you may want it to close itself. Both are opt-in and off by default.

**A time you set stays set.** Turning the switch off only stops it from firing; the
time is kept, so you never have to type it in again.

- **Scheduled restart**: every N hours, or daily at a fixed time — both can be on.
  When work is running it waits for idle (up to 30 minutes), and only skips that
  round if it never gets idle.
- **Scheduled shutdown**: daily at a fixed time only. It waits for idle the same way
  (up to 30 minutes) instead of giving up the moment work is running. It will not
  reopen by itself — you open the app next day, and it closes itself again.
- **Allow forcing through running work** (off by default): the waiting above is what
  happens when the time comes while work is running. Turn this on and it fires on time
  even if that interrupts a reply. An active plugin installation or update still blocks both actions.
- **Warn before it runs** (on by default): in the last 60 seconds the panel shows a
  live countdown ("shutdown in 42s"), and the title-bar button and sidebar entry change
  colour. Turn it off and it goes completely quiet — with no countdown either.
- **Entry markers** (on by default, grouped under the warning switch): the small dot on
  the sidebar and panel entries, and the title-bar tint. If only the colour bothers you,
  turn off just this one and keep the warning.

**Two different ways to back out, and they are not the same:**

| What you mean | What to press | What happens |
| --- | --- | --- |
| I need a little longer | **Postpone 30 min** | Moves this one run; the schedule is untouched |
| Skip this one | **Cancel this run** | Skips one daily run. For an interval restart, the next full interval starts at the scheduled time or the time of cancellation, whichever is later |
| Never again | the switch in settings | Turns it off for good; the time is kept |

The panel row ("Scheduled shutdown · tomorrow 08:00 / It runs on time if you do nothing")
is always there, so you do not have to catch it in the last minute; the two buttons sit
next to it. **Doing nothing means it runs on time** — ignoring it never skips it.

Postponing a run defers other automatic actions. Changing or disabling that rule
ends the postponement. Cancellation applies only to the run shown in the panel.
After a host reload, a pending wait keeps its original 30-minute deadline.
Expired runs and runs whose rule changed are skipped.

Interval restarts require 10 minutes of uptime and at least 4 hours since the last
automatic restart. **Daily runs are not subject to the minimum interval.** Two
automatic restarts within one hour turn off both restart rules. Scheduled shutdown
remains available.

### Restart history

The panel's top row labels its recent duration explicitly as **"Last window recovery"** when `windowMs` is present (or **"Last ready wait"** when falling back on older records) with consistent 1-decimal precision matching the conclusion and history below. It sits next to the idle
countdown, so it speaks about the last run only — multi-run statistics live in the card below,
where they cannot be misread as "expected wait". The stage breakdown line shows the cumulative **Restart stages total** alongside each phase (`verify`, `stop`, `portWait`, `launch`, `readyWait`, `ready`). The UI has one primary metric per card: **the window disappearing to
the window coming back** (`windowMs`), or uniformly `stages.readyWait` when `windowMs` is unavailable — never mixing metrics across cells.

The history card below is scoped to the **current `profileId`** (compatible with valid legacy records lacking `profileId`; excluding records belonging to other profiles). Its headline specifies the active metric (`window recovery` or `ready wait`) alongside median, average, fastest and slowest over recent valid restarts; then this run's 1-decimal comparison against the median ("matches median" on equal displayed tenths instead of "0.0s faster/slower"); then one row per run (time, metric-consistent duration or `—` when that metric is missing, result). Missed-schedule notices distinguish `rule-changed` cancellations from skipped runs, and public diagnostics clarify that up to the 3 most recent records were inspected (`n` valid samples).

To troubleshoot a restart, match `op-<id>.json` (execution stages and result) with `ack-<id>.json` (host and page receipts) by ID. Older records may include receipts in the `op` file.

Above the rows sits a **duration trend**: oldest on the left, newest on the right, bar
height normalised against the slowest successful restart using the **same metric as the summary** (`windowMs` when available, otherwise uniformly `stages.readyWait` — never mixing the two metrics). Only successful restarts (`ok`) draw green bars (with the latest bar emphasised); scheduled shutdowns (`stopped-by-schedule`), failures (`failed`), "unknown" runs, and entries missing that metric stay out of medians/latest-restart summaries and render a dashed `null` slot rather than a zero-height or error bar (zero looks like "fast", while measured `0 ms` successful samples are preserved at minimum height). Fewer than three valid successful samples draws nothing.

It records **plugin-initiated** actions only — a manual quit and reopen is not logged — and failed (red), "unknown", and scheduled-shutdown (yellow) runs still remain visible in the rows below while sitting out of restart timing averages. **Recording always runs**; the settings switch only decides whether the panel shows the card.

### Hide "Feedback" in the account menu

"Feedback" sits right under "Settings" in the account menu and opens an external page — easy
to hit by accident.

This switch hides it (**off by default**). If the item cannot be identified, nothing happens —
it would rather leave it than touch the wrong entry.

---

## FAQ

**Will a restart lose data?**
A normal shutdown asks the host to flush session logs gracefully on IPC disconnect (subject to `MAIN_EXIT_TIMEOUT_MS`; forced termination if the main process stalls can still interrupt pending flushes). A reply being generated is interrupted and will not resume automatically.

**Why not use one of those "restart dsh web" plugins?**
The desktop app's process model is entirely different from `dsh web` in a terminal; those
plugins cannot work there. See the first technical section.

**The button says "locked" and will not respond.**
A wait or countdown is in progress. Use "Cancel wait" next to it.

**The red "Restart anyway?" is stuck.**
It expires after 15 seconds. If it never clears, status reading is broken — hit "Refresh status".

**The app fails to start after installing the plugin.**
Most likely too much sign-in data. Quit the app fully, delete
`%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies`, then reopen (the file recreates
itself; you will need to sign in again).

**Why did my toggles change on another machine?**
Toggles travel with the profile (they live in the plugin settings file), not with the browser.
That is deliberate: it prevents the old "change a toggle, restart immediately, toggle snaps
back" problem.

---

# Technical details

For anyone interested in the implementation or contributing. Not needed for daily use.

## Why a dedicated plugin is required

The desktop process model is nothing like `dsh web` in a terminal:

```
DeepSeek Harness.exe            ← Electron main: window, tray, auto-update
  └── DeepSeek Harness.exe      ← host child (same exe + ELECTRON_RUN_AS_NODE=1)
        └── this plugin         runs dsh-desktop-host, listening on 127.0.0.1
```

Two consequences follow:

1. **The host exiting is not an app restart.** The main process treats a child exit as a
   fault and shows a recovery dialog (whose default button is "restart the app") — workable,
   but it needs a human click every time.
2. **The main process gives plugins no restart channel.** The full IPC surface is
   `shutdown` / `quit-inspection` / `update-tasks` (main→host) and `ready` / `fatal` /
   `shutdown-complete` / `platform-session` (host→main); the renderer-side `DESKTOP_IPC`
   table has no restart either. The built-in "restart app and host" menu item is only added
   in development builds.

So a one-click restart must come from **outside the host**.

## The nine steps of a restart

1. An entry sends a **same-origin POST** to the plugin's own host route.
2. The host applies the install hard-guard, then holds a state machine of
   waiting / countdown / paused-ask / executing. Normal requests wait for verified idleness;
   an explicit immediate request still has to clear the install and identity guards.
3. On success it writes a handoff descriptor, spawns a **detached helper** using
   `process.execPath` (the app itself) with `ELECTRON_RUN_AS_NODE=1`, and returns `202`
   immediately. The helper needs neither a system Node nor `dsh` on PATH.
4. The helper waits 1.5 s so the response reaches the browser first, then reads the main
   process's **command line and executable path** while it is still alive (arguments must be
   preserved; the path identifies the target for a last-resort kill).
5. The helper ends the **Electron main process**, **deliberately without `/T`** (see
   "Sessions always finish writing" above).
6. It waits for the main process to disappear, then for the listening port to be released —
   probed by **connecting**, not binding: a speculative bind would occupy exactly the port
   the replacement needs.
7. If the port lingers, it only touches leftovers provably belonging to this instance by
   **parentage, path and start time**. Never widened by image name, never a same-path
   sibling instance; when identity cannot be proven it aborts and records why.
8. It relaunches with a **clean environment** — `ELECTRON_RUN_AS_NODE` must be removed,
   otherwise the new "app" starts in Node mode as a windowless process. If the new instance
   exits immediately it retries (3 attempts by default), and only then gives up with a dialog
   asking for a manual launch.
9. The handoff directory keeps the last 20 handoff/log sets; per profile, the last 20
   completed operation records are kept reclaimable. Pending, unknown and
   unread-referenced records are protected.

## Three identity checks: what earns it the right to kill

Ending a process by PID risks two failures: **killing the wrong one** (PID reuse) and
**killing blind** (unreadable process table). This version tightens both:

1. **A full re-read immediately before the kill.** The earlier snapshot only establishes
   *who the target is*; it never authorizes a kill. Right before `taskkill`, a fresh process
   table is compared on **PID, parent PID, executable path and creation time** — all four
   must match.
2. **Only `ESRCH` counts as "already exited".** Signal-0 probing is three-valued:
   - `ESRCH` (no such process) → confirmed gone, skip the kill and continue
   - `EPERM` / `EACCES` (insufficient permission) → **unverifiable, refuse** — never
     treated as "disappeared"
   - Empty table, or the target row missing while the PID is still alive → **suspected
     reuse, refuse**
3. **When antivirus blocks the process query, it refuses rather than degrading.** Identity
   checking depends on a system CIM query. If antivirus blocks hidden PowerShell execution
   and the table comes back incomplete, the restart **aborts with a stated reason** instead
   of "we cannot see clearly, so kill without checking". Better to do nothing than to kill
   blind.

One more gate afterwards: it waits for the main process to **actually disappear** (again only
`ESRCH` counts). On timeout it reports `stop-failed` and **does not launch a replacement** —
starting a second instance over a half-dead one only makes things worse.

## Operation Records & Receipts

Execution tracking and recovery receipts use single-writer separation with fail-closed validation:

- **Execution record (`op-<id>.json`)**: owned by the detached helper during restart execution (the host only writes the initial pending record pre-spawn or failure if the helper never stays alive). Corrupt, wrong-type, or mismatched (`id` / `profileId`) files fail closed, preserving original bytes without auto-rebuild.
- **Recovery receipt (`ack-<id>.json`)**: written exclusively by the new host boot handler and `?clientReady=` endpoint (`hostReadyAt`, `readyHostPid`, `readyHostPort`, `clientReadyAt`, `clientReadyQueryMs`), projected monotonically with `op` on read only when host identity (`readyHostPid`) and monotonic timestamps hold (new-protocol receipts never fall back to selecting unrelated listener ports such as `9230` when `readyHostPort` is null/unset, `failed` is never upgraded, and legacy embedded receipts / mixed versions remain compatible). Paired `ack-*` files retire alongside completed `op-*` files, and orphan acks expire after 7 days.

A receipt is bound to the **current profile, install instance and restart identifier**; the
helper hands that identifier only to the instance it launched, and the new host claims and
**consumes it once** within a short window. A failed schedule invalidates the record.

Public diagnostics (`GET /dsh-desktop-restart/api/diagnostics` and the Settings copy button) use a **strict enum & allowlist** (version, platform, enablement, fixed safe error/missed categories with unknown slugs collapsed to `other` / `unknown` / `schedule`, scheduled shutdown receipts marked as N/A and confirmation asserted only with real host+client receipt evidence, stage timings, schedule state, and aggregate counts/telemetry numbers only). Raw log tails, arbitrary error text or unknown slugs, paths, usernames, filenames, executables, PIDs (including `readyHostPid`), cookies, and raw `restartId` / `profileId` tokens are excluded; full logs remain local.

The receipt separates request time from **host-ready time**. It proves the new host loaded
the plugin; it does not mean the whole UI, every plugin or all background jobs recovered.
The panel calls `downtimeMs` **handoff time**, not frame-accurate UI downtime.

**A receipt may arrive late, and it will be waited for.** On real machines the new instance
can take over ten seconds to load this plugin, so beyond the main wait window there is a
20-second grace poll; and after that, before deciding "result unknown", there is one final
re-read. That recheck is not theoretical neatness — it has already caught a false alarm on a
real machine: the receipt landed in the gap between "main window closed" and "window probe
started", and the older logic would have called a success "unknown". The match is proven by
the nonce (id, profile, and the `hostReadyAt` / `clientReadyAt` ordering), not by the port
and not by the process table.

## Mutual exclusion: two instances wanting to restart

Cross-process exclusion uses `desktop-restart/restart.lock` (atomic creation plus stale-lock
takeover).

Taking over a stale lock is careful work: a `restart.lock.recovery` marker first expresses
"I am inspecting", then the old holder's PID must be proven gone (again only `ESRCH`;
permission errors and unverifiable states count as refusal). **The recovery marker belongs to
its writer**: if the writer died (crashing between "create marker" and "clean up"), takeover
uses an **atomic `rename`** — on Windows renaming onto an existing target fails, so exactly
one of two competitors wins. That rules out "B uses stale evidence to delete A's new marker
and new lock". Alive or unverifiable holders are refused with a manual way out.

## Stage timings

A restart's cost is split into checkable stages, written to the operation record (visible in
both the panel and diagnostics):

| Stage | Covers |
| --- | --- |
| `verify` | Handoff confirmation, identity verification, argument recovery |
| `stop` | Ending the main process until exit is confirmed |
| `portWait` | Waiting for the port to be released (including leftover cleanup) |
| `launch` | Launch attempts and the survival check |
| `readyWait` | Waiting for the receipt plus the grace poll |
| `ready` | Closing out: window probe, final re-read, writing the verdict |

Splitting them makes "where is it slow" obvious. `launch` used to absorb the entire
receipt wait, so a 2.6-second launch looked like 24 seconds — the remainder is **the new
instance loading this plugin**, which the plugin cannot influence and should not be blamed
for.

## Interface conventions

The UI uses **official primitives**, not lookalikes:

- The top sidebar row occupies the official panel seat (`sidebar.panellist`): the plugin
  registers `id / order / label` plus an icon component, and the sidebar draws the row
  itself — so it cannot look unofficial.
- The main panel follows the same seat's page layout (task board): full height, official
  background, 16px/700 title on the same line as the top-right status word.
- The footer entry occupies `sidebar.footer.action`, copying the 42px action row of the
  existing occupant; it becomes a 36×36 circle when the sidebar collapses to a rail.
- The header button copies the real official button in that seat.
- Colour semantics use official tokens: danger red for confirmation and warning, a secondary
  warning tone for waiting/countdown, error colour for failure; with reduced motion enabled
  it does not spin.
- **The confirmation state is shared across entries**: the first click in any one of them turns
  the header, the sidebar footer and the panel into the confirming state at the same time; a
  second click in any of them executes, and after 5 seconds they all revert together.
- The panel states two facts up front: **task check** (running / none running) and
  **next idle countdown** (0 means no waiting).
- Official components are declared in `dsh.client.inject` so the loader registers them
  before this plugin runs; if upstream renames or moves a package and the require fails, it
  falls back to its own styles copied **verbatim** from official values.

Full cross-reference (official CSS word-for-word plus upstream source paths) is in
`docs/official-ui-standard.md`.

## Toggles and configuration

Entry toggles are **on by default** (the general-settings row and the header refresh button
default to off; the account-menu item still has to pass a structure check). The
`/restart-desktop` slash command is unaffected by these toggles: it is controlled by the
`command` config key and accepts no settings-page write.

Toggles live in the **plugin settings file** `~/.dsh/desktop-restart/settings-<profile>.json`.
Not in browser localStorage, because a plugin restart is a **hard kill**: localStorage writes
Chromium has not flushed are lost — which shows up as "change a toggle, restart immediately,
the toggle snaps back". The settings file survives hard kills; localStorage is only a
per-page cache.

**Defaults** come from the plugin config, in the plugin's row in
`~/.dsh/profiles/<profile>/cordis.patch.yml`:

```yaml
config: { panel: false, footer: false, header: false, settingsRow: false, accountMenu: false, command: false, enabled: false }
```

| Toggle | When off |
| --- | --- |
| Top sidebar panel entry | The top sidebar row disappears (and with it the main-area panel) |
| Sidebar footer entry | The footer row disappears |
| Conversation header button | The header button disappears |
| Header refresh button | The "refresh" control disappears (off by default) |
| Settings → General row | The read-only status row disappears |
| Account menu entry | The restart item disappears from the account menu |

## Sign-in cookie health check

Settings shows the last downtime check: the estimate, the 16 KiB default limit, the auth
cookie count and the check time. It runs **asynchronously on a worker thread after the old instance exits during the restart window** — not as live monitoring; with no sample it says "no downtime check yet", and ordinary manual starts/exits do not refresh it.

"Back up the cookie database on restart" is off by default; the "80% early warning" is on.
The sampling and backup connection is **always read-only**; an optional consistent backup
keeps the newest 3.

"Prune old sign-in tokens on restart" is off by default. When enabled, each restart through
this plugin (after the old instance has fully exited) trims redundant `dsh-auth-*` rows on
`127.0.0.1` down to the newest 3 in that async restart worker — the **only** action that writes to the database: it backs
up first and only deletes when the backup succeeded, otherwise nothing is deleted that round (aborting at timeout avoids blind deletes).
Keeping 3 is a safety margin: whether the host accepts only one token cannot be proven by a
plugin.

The check runs on a worker thread with an 8-second budget, then terminates and joins, so a
stuck database cannot stall the restart. Backups write `.partial` first then rename; only
complete files take part in retention. Raw stdout/stderr of the new instance is **not**
written to diagnostics by default (it contains tokens and other private strings); enable it
explicitly with `DSH_DESKTOP_RESTART_CAPTURE=1` when diagnosing.

> Upstream DSH 0.2.2 fixed the root cause of "accumulated auth data prevents startup", and
> the measured cookie database has returned to baseline. This feature is therefore more of a
> **sentinel**: quiet normally, early warning if upstream ever regresses.

## Temporary snapshot preview

DSH's change-comparison snapshots live in the system temp directory as
`dsh-workspace-changes-*`; a crash can strand copies, but **age alone does not prove an
orphan**.

A candidate must be a real directory with the exact prefix, created before this host started,
at least 24 hours old, and with no writes anywhere in its tree since startup. Symlinks,
junctions, unreadable or incompletely checkable trees are conservatively skipped.

Results report scanned count, candidate count, estimated size and the reason nothing was
deleted — **candidate size is never presented as freed space**. Deleting candidates is a
separate switch (off by default) bound to a **single-use `previewId` from an explicit manual preview**
(6-second click-time client window with one-shot timer cleanup + short 15-second server TTL; startup auto-scans are read-only and never grant delete tokens; toggling delete off or authorization changes immediately revokes active tokens and stops pending sweeps). Immediately before `rm`, deletion re-verifies directory identity (`dev`/`ino` when available), size, file count, timestamps, and symlink checks; the preview path never deletes.

## API

`GET /dsh-desktop-restart/api/status` returns `restartRequest` with `state`
(idle / waiting / countdown / paused / executing / terminal), `countdownRemainingMs`,
`countdownUntil`, `deadlineAt`, `pausedReason` and `ask`.

`POST /dsh-desktop-restart/api/restart?choice=wait|now|cancel` is only valid while paused;
new clients also send `ask` and `request` (the original request id). **Both cancellation and
immediate execution bind to the original request**: if an active request exists and the id is
missing or mismatched, the reply is 409 — so a late cancellation or confirmation from another
window cannot damage the restart you just queued. `terminal` is history, not an active
request; cancelling it is an idempotent no-op.

`POST /dsh-desktop-restart/api/prefs?countdown=<integer>` saves the next countdown (0–60);
out-of-range or non-integer returns 400 without changing the stored value.

`POST /dsh-desktop-restart/api/prefs?clearOp=1` clears a completed restart state (the
"I checked — clear restart state" action). Only terminal states or missing records are
accepted; a `restart.lock` still held by a live process returns 409.

The client only mirrors host state: polling every 2 seconds while waiting/counting
down/restarting, slowing to every 5 seconds when unread diagnostics exist. Countdown display
is computed from the host's `countdownUntil` plus a local one-second clock and **cannot
decide execution**.

## Security model

`POST /api/restart` completes every check before acting:

| Check | Rejection |
| --- | --- |
| Method is not POST | `405` with `Allow: POST` |
| TCP peer is not loopback | `403` |
| `Host` is not a loopback name | `403` |
| Carries `forwarded` / `x-forwarded-for` / `x-real-ip` | `403` |
| No browser session credential | `401` |

When the platform auth service is unavailable, write routes return `503` rather than
allowing through.

That gate follows a renamed DSH API, so both names are accepted, newest first:
`connection.requestRejection(request) -> 401 | 403 | undefined` on 0.2.1–0.2.2, and
`connection.admit(request) -> { peer } | { rejection: 401 | 403 | 503 }` from 0.2.3 onward,
which removed the old name. An implementation that only knows the old name turns every write
route into `503` on 0.2.3 — the panel then says the composition lacks platform auth and the
restart button greys out. `admit`'s 401 / 403 are passed through unchanged; `503` is reported
as “platform auth temporarily unavailable” (retryable) and kept apart from “this composition
has no such service” (a configuration problem). A return value that is neither `{ peer }` nor
a known `rejection` is **refused**: `admit` is the only credential gate on the write routes,
so an unrecognised shape must not count as a pass.

On 0.2.3, `admit` must also be called from a context that **injects**
`connection.authentication`: Cordis only lets a fiber that declared that dependency read it,
and otherwise throws `cannot get property "connection.authentication" without inject`, which
still turns every write route into `503` (reproduced on alpha.2 and alpha.3, 2026-11-28).
Each plugin instance uses **optional injection** for both `connection` and
`connection.authentication`. It switches to the injected context when both services are
ready, in either startup order. Hosts without the separate authentication service
(0.2.0 / 0.2.1) keep using their original admission API.
From 0.2.3 the host also applies a default “authentication required”
policy to plugin routes, so requests without a session credential are refused with `401`
before the handler runs; this plugin's gate is a second line of defence on new hosts.

Settings writes likewise require same-origin POST and accept exactly one
key per request: unknown entries, `command`, multiple keys, duplicate keys and malformed
JSON all return `400`.

## Diagnostics and settings storage

Host settings use `desktop-restart/settings-<profileId>.json`, isolated per profile
directory identity. When the new file is absent and a legacy `settings.json` exists, the new
file is created exclusively and copied once; the old file's contents are preserved.

Failed and unconfirmed outcomes create one **redacted** diagnostic per "operation id +
outcome class" and attempt a Windows toast. Without permission or confirmed delivery the
plugin still shows an unread reminder until you mark it read. Diagnostic content excludes
process paths, command lines and credentials.

Once a restart is **confirmed recovered** by the new instance, the host auto-marks earlier
unread diagnostics as read (the marker carries `auto` and the closing restart id), folding
them into the read section; the records themselves are kept, and deleting the read marker
restores them.

**"Clear read diagnostics"** sits at the right of the read section header. It removes read
records only — unread ones are never touched, because an unread record is an alert you have
not seen yet, and clearing it would be hiding it.

## Supported platforms

### Platform support

| Platform | Status | Commands used for a restart |
| --- | --- | --- |
| Windows | verified on real hardware | PowerShell/CIM, `taskkill /PID /F`, `netstat -ano`, `reg`, Windows toast |
| macOS | verified on real hardware by the contributor (DSH 0.3.0-rc.1 + plugin 0.6.0, full chain `result=ok`) | `ps`, `kill -9` (SIGKILL on the main process only), `lsof -nP -iTCP -sTCP:LISTEN`, `scutil --proxy`, window detected by its renderer process |
| Others | refused at the entry point | — (`platformUnsupported()` returns 409 and says the platform is unsupported) |

### macOS porting notes (2026-12-13)

- Only the **Electron main process** is killed (SIGKILL, never the process group), so the host sees its
  IPC drop, shuts down gracefully and flushes sessions; the app is then relaunched with a clean environment.
- Launch arguments are recovered from `ps` output by stripping the executable path prefix — macOS app
  paths contain spaces (`…/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`), so the Windows-style
  tokenizer would shred `argv[0]` and every restart would be refused as `args-uncertain`.
- "Window shown" is judged by the main window's renderer process, which needs no Accessibility permission.
  Consequently the window is **not** brought to the foreground (that would require automation permission);
  the diagnostic text tells you to find it in the Dock.
- System banners are **honestly downgraded** on macOS: failure diagnostics still appear as unread entries
  in the panel and as redacted HTML, but the plugin does not pretend a toast was shown.

### macOS sample

A clean end-to-end macOS restart sample (2026-12-13, contributor hardware; host, helper and the new
instance are all v0.6.0):

| Item | Value |
| --- | --- |
| Host | DSH 0.3.0-rc.1 / Electron 44.11.5 / Chromium 152 |
| Result | `result=ok`, `helperVerified=true`, `argsPreserved=true` |
| Window | `windowMs=1334` (close → shown) |
| Receipts | `hostReadyAt` 17:18:28.299Z / `clientReadyAt` 17:18:32.755Z |
| Stages | verify 1612 / stop 302 / portWait 7 / launch 1393 / readyWait 6067 ms (9381 total) |
| Processes | old main 39040 → new main 40337, `readyHostPid=40521` |

Windows on the same DSH version measured 17.0–28.1 s to window and 18.9–31.0 s of `readyWait` across
three samples. macOS is clearly faster here (1.3 s / 6.1 s), but the hardware, session load and launch
arguments all differ, so this is **not** a "Windows is slower" conclusion — just the recorded facts.

Two details the contributor verified on real macOS hardware (2026-12-14, DSH 0.3.0-rc.1 / Electron 44 / Chromium 152):

- **The cookie database lives at the userData root, not under `Network/`**:
  `~/Library/Application Support/@deepseek-ai/dsh-desktop/Cookies`. On Windows it is `<userData>/Network/Cookies`.
  Do not apply Chromium's general rule across platforms. The code probes both layouts anyway
  (prefers `Network/Cookies`, falls back to the root `Cookies`). That database is empty (0 rows) on macOS, so the
  sign-in cookie health check reports "normal" with no information — a known limitation, not a restart problem.
- **Renderer process name matches**: `DeepSeek Harness Helper (Renderer)`, so `/Helper \(Renderer\)/` hits.
  Other apps also have `X Helper (Renderer)` (QQ and friends); the probe only walks children of the new main
  process pid, so there is no false positive.

What DSH itself ships (checked against the official update feed, 2026-12-14):

| Platform | Channel | Version |
| --- | --- | --- |
| Windows x64 | stable / nightly | 0.3.0-rc.1 |
| macOS Apple Silicon | stable | 0.3.0-rc.1 |
| macOS Intel | nightly only, pinned at 0.2.1-rc.4 (2026-10-27) | old |

So Apple Silicon Macs run the same DSH version as Windows and this plugin's macOS support is usable there;
Intel Macs are several releases behind on the host itself, which is outside this plugin's verification scope.

## Relationship to other plugins

### Experimental "session auto-resume" (`@deepseek-ai/dsh-session-auto-resume`)

DSH ships this experimental bundle (off by default; enable it in Plugins → More → Experimental plugins).
The two are **complementary**: this plugin makes sessions flush before the restart, and that one makes the
interrupted turn continue after it.

How it works, and what we measured (2026-12-14, real hardware):

- It marks a session when a turn starts; the marker survives `turn/end` only when the Agent was released —
  which is exactly what a restart does.
- On the next Host start it applies `policy` (default `resume`): closes the interrupted turn, writes error
  results for unfinished tool calls, then sends a "the Harness was restarted, please continue" message and
  **starts a new turn per session** (model calls happen).
- Measured timeline: restart 17:32:04.9 → host ready 17:32:22.3 → **resume began 17:32:27.4** → page ack
  17:32:37.7. Its storage gained a `runs` entry with status `resumed`, and this session really was resumed.
- `settleMs` defaults to 60 s: if the Host exits again within 60 s of starting, it switches to
  `unsettledPolicy` (default `ask`, a card asks you first). The 10-minute startup guard applies to interval
  restarts. A daily run or a resumed wait can fall within those first 60 seconds.

Two things to know once it is on:

1. **A scheduled restart may not fire on time**: resumed sessions are immediately running, so this plugin's
   "work in progress" check trips and the scheduled restart waits for idle (up to 30 minutes) before giving up.
2. **Cost**: every restart opens a new turn for each interrupted session, with the full history plus about
   80 tokens of continuation message.

This plugin itself is unaffected: `op` records, both receipts and `helperVerified` / `argsPreserved` stayed
intact with auto-resume enabled.

## Testing and acceptance boundaries

- Package version `0.6.2`.
- **Windows desktop retest** (DSH Desktop 0.3.0-rc.2) for [#8](https://github.com/luoshuizhiwei/dsh-desktop-restart/issues/8). The restart button in the panel was available after all three cold starts. Both restarts triggered from the panel received page receipts. Settings changes were saved and read back successfully.
- **Windows desktop restart** (DSH Desktop 0.3.0-rc.3, plugin 0.6.2, 2026-12-16): `result=ok`, `helperVerified=true`, `argsPreserved=true`; the new host was ready and its window appeared, and the old main process had exited.
- **Earlier Windows candidates** covered countdown cancellation, a single restart after a task finished, postponements and schedule changes, preview and cleanup of 21 snapshots, history trends and diagnostics. The full restart sequence was tested on macOS in earlier versions.
- **Offline coverage**: 10 test suites (smoke + pure-function/VM/temp-fs regressions for host, client, helper process/snapshot behavior) covering three-state helper liveness probing (`EPERM`/`EACCES` lock & single-spawn preservation), scoped final-shutdown target identity verification (explicit field conflicts refuse immediately without retrying, unrelated incomplete rows ignored, pure transient missing-field `unknown` retried once, strict whole-table preserved elsewhere), bounded `netstat` failure backoff while client receipt is absent, single-writer `op`/`ack` projection and timestamp/host-PID validation, new-protocol port selection without falling back to `9230`, single-use `previewId` + 6-second click/revocation snapshot cleanup, enum-allowlisted diagnostics (`diagnostics` 3-record sampling scope & valid sample count clarity), UI separation of idle / running tasks / queued messages + waiting guidance, non-contradictory snapshot cleanup lifecycle + honest delete-revoke failure handling + concurrent preview/scan arming safety + accurate remaining counts beyond 20 candidates, unified 1-decimal `windowMs`/`readyWaitMs`/stage-total labeling, valid-success-only trend bars with `0 ms` floor and `<3` gating, `rule-changed` schedule cancellation + equal-to-median tie phrasing, failure rollback, retries, localisation, cross-instance isolation, lock takeover and preview protection. CI runs these on Ubuntu Node 20/22/24 and Windows Node 24.
- **Remaining coverage gaps** include a new macOS desktop run, prompts for queued messages without running tasks, partial deletion failures, screen readers, frame-by-frame visual stability, keyboard menu navigation and narrow layouts across themes. Offline tests are counted separately from desktop runs.
- Core restart requires Node.js ≥ 20; the cookie health check requires Node.js ≥ 22.16
  (`node:sqlite`) and is skipped automatically on older versions.
- Development commands: `npm test` (ten chains), `npm run lint`.
