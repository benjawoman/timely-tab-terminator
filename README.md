# Timely Tab Terminator

<img src="icons/icon-48.png" alt="Timely Tab Terminator icon" width="72" align="right">

A Firefox extension that closes the tabs you forgot about. Each window keeps a target number of tabs; above it, tabs you haven't used for a while close on their own. Their titles and addresses are saved in a searchable cleanup history, so you can reopen them.

## How cleanup works

- **Per window** — each window has its own count against **Target tabs** (default 20), with pinned tabs counted separately. Automatic cleanup never takes a window below the target, except for blank new tabs and, if you turn it on, **Close unused tabs under the target**.
- **New Tab and Home** — empty New Tab and Home tabs close after 5 minutes unused, whatever the count. `about:blank` stays open.
- **Firefox's own pages** — Settings, Add-ons, Downloads and the like close like websites.
- **Idle limit** — above the target, a tab closes once it has been unused for the **Idle limit** (15 minutes for new installs; an update keeps the limit you had saved). Recent use can give a tab up to 4× the Idle limit; the time counted as recent use halves each day. Set **Target tabs** to `0` to drop the count requirement; protections still apply.
- **Close unused tabs under the target** (optional, off to start) — a tab you've used can also close in a window that has room, once it has been unused for the Idle limit. Tabs with 10 minutes or more spent on them, and background tabs you never clicked, stay until the window is above the target. Only time with Firefox running counts: long stretches closed or asleep don't. Tabs already open when you installed or updated stay under the target until the add-on has seen you use them. It changes nothing when Target tabs is `0`.
- **Gradual** — automatic cleanup checks once a minute and closes up to 5 tabs per window each time.
- **Startup pause** — automatic cleanup waits 5 minutes after Firefox starts, and again after the computer wakes from sleep (a gap of more than 5 minutes between checks). **Run now** is not held back.
- **Unread grace** — a tab opened in the background that you never clicked gets at least this long (default 10 minutes) before idle cleanup can close it. It still counts toward the target and follows the Idle limit.
- **Ask before closing** (optional, off to start) — tabs cleanup would close wait for your OK in the popup instead; a number on the toolbar icon shows how many wait in the current window. No answer keeps a tab open. Blank new tabs still close on their own.
- **Saved first** — a tab's title and address are saved in cleanup history *before* it closes. If saving fails, the tab stays open. Blank new tabs aren't saved: there is nothing to bring back.

## Never closed

- The selected tab in each window, tabs still loading or asking for attention, and tabs using the camera, microphone or screen sharing
- Tabs marked **Keep** (one click in the popup; shown with 📌)
- Whitelisted sites (subdomains included), extension pages, local files, reader view, and Firefox's session-restore page and developer toolbox (`about:debugging` can close)
- Both panes of the Split View on screen
- Tabs in a tab group, unless you turn that off (**Protect groups by default**, or each group's own checkbox)
- Pinned and audio-playing tabs, unless you allow them (**Pinned**, **Audible**)
- Tabs in a container other than the default one
- Tabs reopened from cleanup history, for their first hour
- Private windows — the add-on never closes or counts private tabs
- Tabs hidden by another add-on (tab-group add-ons, for example) — they don't count toward the target either

## The popup

- **Current tab** — its site and how long it has been open, plus **Whitelist** and **Keep** buttons
- **Tabs in this window** — longest open first, with the selected tab last; hover a tab's age for its idle time. Tabs that would close, or are waiting for your OK, are marked, and "to close" counts the ones closing on their own. 💤 means Firefox unloaded the tab to save memory
- **Waiting for your OK** — with **Ask before closing** on: each waiting tab with a ✓ (close it) and a ✗ (leave it open until you've used it again), plus **Close all** and **Leave all**
- **Tab groups** — this window's groups, each with a **Protect this group** checkbox
- **Restore** — one click reopens the latest cleanup still in history
- **Run now** — closes, after you confirm, the tabs in *this window* that match the rules right now. It works even while **Enabled** is off. Optionally it also closes tabs *open* longer than a set time (**Run now also closes tabs older than**), regardless of the count or recent use
- **Search cleanup history** — the tabs cleanup closed in the last 30 days (up to 2,000), searchable, each with **Reopen**. Blank new tabs aren't listed

## Settings

| Setting | What it does |
|---|---|
| **Enabled** | Turns automatic cleanup on or off. **Run now** still works while it's off |
| **Idle limit** | How long a tab can sit unused before it may close, in windows with more tabs than the target (any window when the target is 0, or with **Close unused tabs under the target** on) |
| **Target tabs** | Per window: with this many tabs or fewer, only blank new tabs close (and unused tabs, if that switch is on). Pinned tabs have their own count. `0` = no target |
| **Close unused tabs under the target** | Tabs you've used for under 10 minutes in total can close after the Idle limit, even in a window at or below the target. Off to start |
| **Unread grace** | Minimum time for background tabs you never clicked; `0` turns it off |
| **Ask before closing** | Tabs cleanup would close wait in the popup for a ✓ instead (blank new tabs still close on their own). Off to start |
| **Protect groups by default** | Tabs in tab groups are never closed; each group's checkbox can override it |
| **Pinned** / **Audible** | When checked, pinned tabs / tabs playing audio can close too |
| **Whitelist** | One site per line; never closed. Pasted addresses, `*.` and `www.` are reduced to the site name, so `www.example.com` covers `example.com` and its subdomains |
| **Run now also closes tabs older than** | See **Run now** above |

Switches save the moment you flip them; the numbers and the whitelist save with **Save**.

## Cleanup history

- Kept on this computer for 30 days, up to 2,000 tabs per browsing mode.
- Reopening uses Firefox's own closed-tab record when it still has one; otherwise it opens the page address again, which may not bring back unsaved text on the page. Firefox doesn't let add-ons open its own pages (such as Settings), so those can't be reopened once Firefox has forgotten them.
- Private tabs are never recorded. **Clear history** works from a normal window.

## Installation

### From Firefox Add-ons (AMO)

Search for **Timely Tab Terminator** on [addons.mozilla.org](https://addons.mozilla.org).

### Manual (temporary, for development)

1. Clone or download this repository.
2. In Firefox, go to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and pick `manifest.json` in the project folder (or a zip of the extension files).

Temporary installs are removed when Firefox closes.

## Built with AI

The code was written and reviewed with AI tools, mostly Claude and OpenAI Codex, with me deciding how it should behave.

## Privacy

Timely Tab Terminator collects no data and sends nothing anywhere: no analytics, no outside requests. Settings, the whitelist and cleanup history stay in Firefox's local storage on your computer; a record of when Firefox was running (used by **Close unused tabs under the target**) stays there too; per-tab details (open time, time spent, Keep) are stored on each tab through Firefox's session storage.

## Requirements

- Firefox 139 or later (needed for Tab Groups support)

## License

MIT
