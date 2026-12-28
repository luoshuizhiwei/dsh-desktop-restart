# One-click restart for the desktop app · dsh-desktop-restart

**Adds a "restart" button to DeepSeek Harness Desktop.** One click: the app shuts down and comes back by itself — sessions still flush to disk, it asks first when you are busy, and it tells you how it went. Works on Windows and macOS.

English | [简体中文](README.md)

> Found a problem or have an idea? Tell us on [GitHub Issues](https://github.com/luoshuizhiwei/dsh-desktop-restart/issues).

![Main panel](https://raw.githubusercontent.com/luoshuizhiwei/dsh-desktop-restart/master/docs/images/panel.png)

## Why this exists

DSH Desktop ships no restart entry point. Closing the window and reopening it can leave background processes behind; ending a process in the system process manager (Task Manager on Windows, Activity Monitor on macOS) can hit the wrong one of several identically named processes, or tear a session log mid-write.

This plugin turns "restart" into a button. It ends **only the Electron main process**, so the host exits gracefully and flushes session logs to disk. A reply being generated is interrupted and will not resume automatically — the plugin does not send messages to sessions and does not replay work for you.

## Usage

### Where to restart

**Five restart entry points:**

| Entry | Where | How |
| --- | --- | --- |
| Sidebar top | Top of the left sidebar's entry list | Opens the restart panel; restart from the panel button |
| Sidebar bottom | Bottom of the left sidebar | Click twice to restart |
| Conversation header | Right side of the chat header | Click twice to restart |
| Account menu | First item in the avatar menu | Click twice to restart |
| Slash command | Type `/restart-desktop` in the input box | Enter restarts |

There are also two auxiliary items that **do not restart anything**: the read-only status row under Settings → General, and the "Refresh" button at the right of the chat header (refreshes plugin status only, no page reload). Both are off by default.

You can turn off any entry you do not want under **Settings → Restart desktop app**; changes take effect immediately, no restart needed.

### When you are busy, it will not force its way

- With work running (generating, running tools, queued messages or background jobs): the first click does not restart — the button turns red and reads "Still restart?", saying what will be interrupted; **a second click is required**. It resets after 15 seconds (configurable, 5–60 s).
- Or choose **Wait for idle**: it restarts once the work finishes (up to 30 minutes; it says plainly if it gave up).
- While a plugin is installing or updating: **blocked** — try again when it finishes.

### After the restart

- How long the window took to return, the stage timings (verify, stop, launch, wait for ready…) and whether it succeeded.
- **The verdict no longer waits for the page to finish loading**: as soon as the new host is ready, the new process is running and its window has appeared, the restart counts as successful — usually a few seconds before the page receipt arrives; the receipt is completed automatically when the page connects. That is why a record may occasionally say "port not obtained": the verdict was already written and the port was not checked again. The restart still succeeded.

## Install

```sh
dsh plugin add @luoshuizhiwei/dsh-desktop-restart
```

After installing or updating, **fully quit and reopen DSH** so the interface and host load the same version.

## Small extras (each can be turned off)

- **Scheduled restart / shutdown**: one "Scheduled runs" card — an "every N hours" restart row on top, then up to 12 calendar schedules where you pick restart/shutdown, an exact date and time, and a repeat rule (once, daily, weekly, monthly, yearly, or custom interval). Includes quick presets (in 30m / 1h / 2h / tonight 23:00 / tomorrow 04:00), dialog editing and duplication, per-plan "Wait for idle / Run directly" toggle, configurable auto-restart breaker (default 2 restarts in 1 hour; adjustable or toggleable), live next-3-run preview with overlap/breaker/duplicate warnings, direct keyboard date/time entry, and one-click cleanup for ended one-time schedules. If repeated "Cancel this run" clicks push an interval restart too far out, use "Restore original schedule" under the interval row to reset it. Daily restart/shutdown rules set in an older version turn into "daily" entries the first time you open Settings → Schedule. The restart panel can expand upcoming scheduled runs; due runs wait for idle by default (up to 30 minutes); optional 60-second heads-up, postpone, or cancel this occurrence. All are off by default.
- **Restart history**: recent plugin restarts with durations, results and a trend — see at a glance where the time went.
- **Sign-in data health check**: checks whether sign-in credentials have piled up (by default only during a restart through this plugin); optional read-only backup and cleanup of old tokens.
- **Leftover temp-file preview**: lists snapshot copies a DSH crash may have left behind; preview only by default, deletion requires enabling it and a second confirmation.
- **Ignore hidden background subagents**: enabled by default; subagent sessions hidden from the sidebar are excluded from busy/idle checks while your sessions, queued messages, and background jobs remain guarded.
- **Hide "Feedback" in the account menu**: hide the easy-to-misclick item (off by default).
- **Hide the "NodeJS inspector" button in the bottom-right corner**: hide the floating gauge button if it gets in your way (shown by default; only the button is hidden — the Ctrl/Cmd+Shift+. shortcut still works).

## Known limitations

- It does not recover interrupted work for you: no conversation resume, no tool-call replay.
- The receipt proves the new host loaded this plugin; it does not mean every plugin and background job has recovered.
- If identity cannot be verified (e.g. blocked by antivirus) or the process table is incomplete, it aborts and says why rather than killing blindly.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| Result unknown | Check the window first; if it looks normal, mark it read |
| Button says "Locked" | A wait or countdown is in progress — choose "Cancel waiting" |
| Button stays grey / says the platform auth service is missing | This DSH setup provides no auth service; upgrading or switching to a setup that includes it restores the button |
| App fails to start after installing | Usually too much sign-in data — fully quit, delete `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies`, then reopen (the file rebuilds itself; you will need to sign in again) |

More detail is in the [technical reference](https://github.com/luoshuizhiwei/dsh-desktop-restart/blob/master/docs/technical.md). The settings page's "Copy diagnostic summary" button copies redacted details you can paste straight into an issue.

## Feedback and ideas

This plugin has been shaped by the people who use it. **If something goes wrong, feels awkward, or could be better, please tell us** — even a small "I did not understand this" or "this message is annoying" helps.

- **Report a problem or suggest an idea:** open an issue at [GitHub Issues](https://github.com/luoshuizhiwei/dsh-desktop-restart/issues). Chinese or English, both fine. Not sure whether it is a bug? Ask anyway.
- **If you can, include:** the version shown at the top of the plugin's settings page; what you were doing, what happened and what you expected (a screenshot helps); the text from "Copy diagnostic summary" on the settings page — it is already redacted (no absolute paths, PIDs or cookies) and safe to paste in public.
- **Feature requests:** describing your situation — how you use the app and where it gets in your way — helps more than a one-line wish.

---

Implementation details, APIs and development notes: [docs/technical.md](https://github.com/luoshuizhiwei/dsh-desktop-restart/blob/master/docs/technical.md).
