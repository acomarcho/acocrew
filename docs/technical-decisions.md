# Technical decisions

Last updated: 2026-11-06

## What we are building

A Slack-like chat app where people in a team can talk to AI coding agents in shared threads. The users are not technical. The agent runs on one central machine (a VM, or a laptop exposed through Cloudflare Tunnel or Tailscale), and everyone connects to that machine from their browser or phone.

Think of it as one shared T3 Code machine that a whole team can use.

## Where these decisions come from

We studied two existing apps that wrap Claude Code in a GUI:

- T3 Code (github.com/pingdotgg/t3code)
- Orca (github.com/stablyai/orca)

The decisions below are based on reading their source code. We learn from their patterns but do not copy their code.

## Decision 1: Claude first

We started with Claude Code and it is still the default. Other models can be used through Claude Code (Decision 14). Codex is a separate, opt-in agent for manual threads (Decision 17).

Why:

- Every agent has its own message format, so every agent needs its own translator. That cost repeats per agent.
- Getting one agent working end to end teaches us what the shared parts need to look like.

What this means for the code: keep the Claude-specific code in one module, behind our own event types. The rest of the app should never see a raw Claude message.

## Decision 2: Use the Claude Agent SDK, like T3 Code does

We drive Claude through `@anthropic-ai/claude-agent-sdk` and its `query()` function. We do not run Claude in a terminal and show the raw terminal output (that is what Orca does by default).

Why:

- We want chat bubbles, tool cards and simple approve buttons. The SDK gives typed messages, which is what a chat UI needs. Terminal output is a painted screen and cannot be turned into chat messages reliably.
- Our users are not technical. A raw terminal is the wrong UI for them.
- Approvals are built in. The SDK calls a function of ours (`canUseTool`) and waits for the answer.

The patterns we take from T3 Code:

1. **The prompt is a queue that stays open.** We pass `query()` an async queue, not a string. Each new user message is pushed into that queue, so one Claude process serves the whole thread.
2. **Translate before sending to any screen.** Raw SDK messages are turned into our own events. Each event carries the whole item (for example the full chat bubble as it looks now) with a stable id, so receiving the same event twice is harmless.
3. **A permission prompt is a paused function call.** `canUseTool` creates a promise, stores it under a request id, and waits. The UI shows the question. The answer resolves the promise.
4. **Number everything, then fan out.** Every event is saved to a log and gets a number that only goes up. After saving, it is sent to every device subscribed to that thread over a WebSocket.
5. **Late joiners get a snapshot plus the rest.** A device that opens a thread mid-turn gets the current state stamped with a number, then only the events after that number. The server starts listening for that device first and takes the snapshot second, so nothing falls in the gap. The snapshot is not the whole thread: see the thread rows under Decision 4.
6. **Messages go straight in.** Several people can send to the same thread. A message is handed to Claude right away. If Claude is busy it picks the message up when it can, sometimes inside the turn that is already running.
7. **Stop and resume.** Stop interrupts and closes the Claude process. The next message starts a new process that resumes the same session.

Sign-in: the central machine uses its own Claude Code login, the same way a shared T3 Code machine would. No separate organization API key.

## Decision 3: Simplified, without Effect

T3 Code is built on Effect, a TypeScript library for managing many things happening at once. We use plain TypeScript.

Why:

- Plain Node already has what the core needs: an async iterator for the queue, a Promise for the permission wait, a set of sockets for the fan-out, and `AbortController` for stop.
- Effect changes how every function is written. It makes the code harder to read for anyone who does not know it.
- Our hard problems are logins, who can see which thread, and keeping agents isolated from each other. Effect does not solve those.

We also start with a much smaller translator than T3's. Theirs is about 7,700 lines because it covers many edge cases. Ours starts with five message types:

| SDK message                  | What we do                               |
| ---------------------------- | ---------------------------------------- |
| `assistant` with text        | Create or update a chat bubble           |
| `assistant` with a tool call | Start a tool card                        |
| `user` with a tool result    | Finish that tool card                    |
| `stream_event`               | Show live pieces while Claude is writing |
| `result`                     | End the turn                             |

Left out at the start, added only when we need them: subagent views, steering mid-turn, fork and rollback, context compaction notices, rate limit tracking.

To keep the door open: the queue, the permission wait and the fan-out each live in their own small module. If the concurrency gets messy later, Effect can be added to those modules without rewriting the app.

## Decision 4: One repo, two apps, one shared package

The repo is a monorepo: one git repo that holds several apps plus the code they share.

```
apps/server      Node. Runs Claude, stores events and serves the WebSocket.
apps/web         The browser UI.
packages/shared  Types and constants that both sides import.
```

What each part uses:

| Part                                                  | Pick                                                  |
| ----------------------------------------------------- | ----------------------------------------------------- |
| Linking the folders                                   | pnpm workspaces                                       |
| Dev server, build, tests, lint, format, running tasks | Vite+ (the `vp` command)                              |
| Web                                                   | React, Tailwind, TanStack Router, zustand             |
| Server                                                | Hono on Node, with the `ws` library for the WebSocket |

Why:

- **No Next.** The server must be one long-running process, because it holds the Claude process per thread, paused permission prompts and connected sockets in memory. Next is built around short request handlers.
- **TanStack Router** type checks links and URL parameters, so a renamed route fails the build instead of breaking for a user.
- **zustand** holds what the web app knows, in two stores. `store.ts` has what the server sent (repositories, threads, people, the open thread). `drafts.ts` has what someone typed and has not sent yet, and saves it in the browser's local storage. A screen reads only the parts it shows, so typing or a streaming answer does not draw every screen again. The same goes inside a screen: in a thread, only the message box reads the draft, so typing does not draw the thread again.
- **Opening a thread.** The server reads the last 100 rows, the steps inside their subagent cards, the to-do list and any unfinished work. The browser draws 18 rows at a time. Scrolling up reveals more, then asks for the previous page with `GET /api/threads/:id/items?before=`. Opening a finished tool card fetches its full input and output with `GET /api/threads/:id/items/:itemId`.
- **Switching threads.** Hovering briefly or moving keyboard focus to a finished thread asks for its opening page without changing the live subscription or marking anything read. The browser keeps up to 12 small pages in memory and drops them on disconnect or logout. Opening a thread always subscribes. If the page is already in memory, the server checks the latest event, chat and read position and sends a fresh copy only if needed. Active threads always get a fresh page.
- **Vite+** is one tool for what would otherwise be five. It came out as 1.0 on 2026-09-28, so it is new. The tools inside it (Vite, Vitest, Oxlint, Oxfmt) are mature, and going back to them directly is a small change. T3 Code uses the same setup.
- **No build step for the server or shared code.** Node runs the TypeScript files directly.

Rules to keep:

- The web app only talks to the server over HTTP (`/api/...`) and the WebSocket (`/ws`). That keeps an Electron shell cheap to add later as `apps/desktop`.
- In development, Vite serves the UI on port 5273 and forwards `/api` and `/ws` to the server on port 5274. The dev server keeps its data in its own file, `~/.acocrew/dev.db`, so trying things out never touches real threads.
- When the web app has been built (`pnpm build`), the server serves those files itself, so there is one process and one port.

Running it for real, apart from development:

- `pnpm stable` copies this checkout to `~/acocrew-stable`, builds it there and starts it on port 5280, with the real data in `~/.acocrew/acocrew.db`. Editing, building or running `pnpm dev` in the checkout does not touch it. That is what lets acocrew be used to work on acocrew.
- It runs as a systemd user service called `acocrew-stable` (systemd is the part of Linux that starts and watches background programs). systemd starts it again when it crashes and when the machine boots. Automations count on that (Decision 10). It used to run in a tmux session, where nothing brought it back. `systemctl --user status acocrew-stable` says whether it is up, and `journalctl --user -u acocrew-stable -f` shows its output.
- A service does not get what a shell sets up. The script hands it the `PATH` and `TMPDIR` of the shell that ran `pnpm stable`, so Claude finds the same tools and puts temporary files in the same place (minus this checkout's own `node_modules` tools, which pnpm adds to the `PATH` of the scripts it runs). Anything else Claude should have (tokens, for example) goes in `~/.acocrew/env`, one `NAME=value` per line.
- Run `pnpm stable` again to update it. That restarts the server, so anything Claude is doing in a thread is cut short (the thread says so, and the next message resumes). The restart is the script's last step, because it also ends the script when Claude runs it from a thread of that same copy.
- Two settings let copies live side by side: `PORT` (default 5274) and `ACOCREW_DB` (default `~/.acocrew/acocrew.db`).
- `ACOCREW_HTTPS=1` is for a copy people reach through an https address. `pnpm stable` sets it. See Decision 8.

Commands, from the repo root:

| Command          | What it does                             |
| ---------------- | ---------------------------------------- |
| `pnpm dev`       | Runs the web app and the server together |
| `pnpm test`      | Runs tests                               |
| `pnpm typecheck` | Type checks every package                |
| `pnpm check`     | Checks formatting and lint rules         |
| `pnpm build`     | Builds the web app                       |
| `pnpm stable`    | Updates and restarts the copy people use |

## Decision 5: SQLite with Drizzle

Everything is stored in one SQLite file on the server machine: `~/.acocrew/acocrew.db`. The code talks to it through Drizzle (a library that lets us describe tables in TypeScript) with the `better-sqlite3` driver.

Why:

- One machine, one file, nothing to install or run next to the server. We have no reason to want Postgres.
- `better-sqlite3` answers right away instead of "later" (it is synchronous). That lets the server sign a browser up for a thread and read what is in the thread in one step, with nothing able to slip in between.
- Because every query holds up the whole server, writes must not wait for the disk to flush. The file runs in WAL mode with `synchronous = NORMAL`: a write is appended to `acocrew.db-wal` and the disk is flushed only now and then (a "checkpoint"), not on every write. A power cut can lose the last few writes but never breaks the file. Without this, the server stalled for 10+ seconds while other programs kept the disk busy (issue #40). To copy the database by hand, stop the server first or use SQLite's `.backup`, since recent writes may still be only in `acocrew.db-wal`.

Tables:

| Table         | What it holds                                                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels`    | One row per repository: its name and folder path.                                                                                                                                                             |
| `threads`     | Title, model, reasoning level, status, folder, branch, and Claude's session id for resuming. Also which automation started it, if one did, who started it, and whether it is private or public (Decision 11). |
| `automations` | One row per automation: its repository, message, time, days, branch, settings, who made it, and whether it is on. See Decision 10.                                                                            |
| `events`      | A numbered log per thread. Each row is one whole item: a chat bubble, a tool card, or an error.                                                                                                               |
| `user`        | One row per account: display name, username, whether it is an admin. See Decision 8.                                                                                                                          |
| `seen`        | One row per person and thread they opened: how far they have seen it (Decision 9), and how far they have read its chat (Decision 13).                                                                         |
| `chats`       | What people wrote to each other in a thread: who, the words, who is tagged, when. Never handed to Claude. See Decision 13.                                                                                    |
| `shares`      | One row per thread and person it is shared with, and what that person can do there (`role`). See Decision 11.                                                                                                 |

A tool card is written to `events` twice, when it starts and when it finishes. SQLite keeps the latest version of each item in `thread_items`, together with its original position and the event number for the full details. This lets the server read one page without replaying the whole thread.

SQLite also keeps a full-text index called `message_search` for saved top-level messages and people-only chat. Both indexes are built once for existing threads and kept up to date by database triggers. Search checks the current repository and the reader's access before limiting results to the 40 newest matches.

How table changes work (migrations):

1. Change `apps/server/src/schema.ts`.
2. Run `pnpm --filter @acocrew/server db:generate`. It writes a new SQL file into `apps/server/drizzle/`. Commit it.
3. Every time the server starts, it applies any SQL files that have not run yet. Nobody runs migrations by hand.

T3 Code does the same "apply on start" thing, but with hand-written SQL files and Effect's own SQL tools, not Drizzle.

## How one message travels

1. The browser posts the message to `/api/threads` (new thread) or `/api/threads/<id>/messages` (reply).
2. The server saves the user's bubble. If the thread has no Claude process, it starts one in the thread's folder (its worktree, or the repository folder; resuming the saved session if there is one). Then it pushes the message into that process's queue.
3. Separately, the server listens to each Claude process for as long as it lives, and turns everything Claude says into our own items (`apps/server/src/translate.ts`).
4. Words still being written are sent to open browsers right away and not saved. Finished bubbles and tool cards are saved to `events`, then sent.

Everything the browser shows comes down the WebSocket. On connect it gets all channels, and the threads that person may see (Decision 11). When it opens a thread it gets that thread's items, then live updates. Requests only go up over HTTP.

## How an image travels

Most people use acocrew from a different machine than the one Claude runs on, so an image has to get from their browser to the server first. We do it the way T3 Code does, minus the parts we do not need yet.

1. Pasting, dropping, or the attach button in the message box all give the browser the image as a file.
2. The browser sends that file to the server on its own (`POST /api/images`), right away. If the image is wider or taller than 2048 pixels, or of a kind the server does not take, the browser first redraws it as a smaller JPEG. The server takes PNG, JPEG, GIF and WebP up to 10MB.
3. The server saves it in an `attachments` folder next to the database and answers with an id. The id is the file name.
4. The message carries only the ids. They are saved with the message, so every device shows the image by asking the server for it (`GET /api/images/<id>`). A click on an image, in the message box or in a sent message, opens it big over the page.
5. When the message is handed to Claude, the server reads the files and puts the images in front of the words.

## How any other file travels

A file that is not an image (a zip, a PDF, a spreadsheet) cannot go inside the message the way an image does: Claude only takes pictures, PDFs and words like that. So it is put where Claude works, and Claude opens it with its own tools (it can unzip a zip, or read a spreadsheet with a script).

1. The same three ways add it to the message box. A file can also be dropped anywhere on the page; the message box shows "Drop files to attach" while one is dragged over.
2. The browser sends it as it is (`POST /api/files?name=<its name>`), up to 100MB.
3. The server saves it in `attachments/files`. Its id is a random UUID, a dash, and its name, with slashes and control characters swapped for `_`. So the name is part of the id, and every device shows it from the id alone.
4. When the message is handed to Claude, the server copies each file into `.attachments/` in the folder the thread works in, and ends the words with "Attached files:" and a line per path. That folder has a `.gitignore` of `*`, so the files are never committed by accident.

Left out for now: images and files that were uploaded but never sent are never cleaned up, and a file cannot be downloaded again from a sent message.

## How Claude shows a picture, a page or a drawing

Claude can show people an image (PNG, JPEG, GIF, WebP, SVG), an HTML page or an Excalidraw drawing in its reply. It is the same idea as T3 Code: Claude saves the file where it works and writes `![title](path)`. The instructions of the acocrew tools tell it so.

1. Before the message is drawn, a step in the web app (`shown.tsx`) points every image whose source is a file path at `GET /api/threads/<id>/shown?path=<path>`. Images from other sites stay blocked, so a reply cannot leak data by loading an address someone planted in a file Claude read.
2. The server (`shown.ts`) gives the file back only if it is one of those kinds, at most 25MB, and inside the thread's folder once links are followed (the repository's folder for a thread with no worktree). Anything else is "not found", the same as a thread the person may not see.
3. Every file comes with a `Content-Security-Policy` that has `sandbox`. An HTML page runs its scripts, but with an origin of its own: it cannot read the login cookie, the app's storage or the API, also when it is opened in a tab of its own. It can still reach other sites, so a page that loads a chart library from a CDN works.
4. The web app picks how to show it from the ending. An image shows as an image, a page in a sandboxed frame, a drawing as a picture made by Excalidraw's own `exportToSvg`. Excalidraw is big, so it loads only when a reply has a drawing, and its fonts are copied into the build so drawing never asks a CDN.
5. A click on an image or a drawing opens it big over the page, the same popup as attached images. It zooms with the wheel, a pinch, a double click or the buttons, and drags.

The file is read each time it is shown, so a reply shows the file as it is now. If Claude changes or deletes it later, older replies change too.

## How the message box knows what Claude can run

Typing `/` in the message box suggests what Claude can run. At the very start of a message that is every command (like `/compact`) and every skill. Later in a message it is skills only, because Claude runs a command only when the message starts with it, while a skill it also picks up from the middle. The message is sent exactly as typed.

1. The message box asks the server once when it opens (`GET /api/commands?thread=<id>`, or `?channel=<id>` for a thread that has not been started yet).
2. The server asks Claude itself. It starts a Claude process in the thread's folder (or the repository folder), calls `supportedCommands()`, and closes it. No message is sent, so it costs nothing and takes under a second. The answer is kept for a minute per folder.
3. Entries Claude marks as built in are shown under Commands. Everything else is a skill: from the folder's `.claude/skills`, from `~/.claude/skills` on the server machine, or from a plugin.

Why ask Claude and not read the skill folders ourselves (T3 Code reads the folders): Claude already applies its own rules, and we checked them in a live run. A skill name used in both places shows once. A skill marked as only for Claude is left out. Plugin skills and old-style command files are included. Reading the folders would mean rebuilding those rules and still missing plugins.

Some commands are hidden with one list of names in `apps/server/src/runner.ts`. They either only change how a terminal looks, or change settings that our own pickers or the server machine's Claude account own, or cut the thread off from its conversation. This matters on a shared machine: in a live run `/config theme=dark` wrote to the real settings file of the Claude account, and `/model` switched the model behind our picker. Hiding only keeps them out of the suggestions. Typing one by hand still sends it.

Also checked live: `/compact` works and shows the "summarized" note. A skill at the start of a message always runs. A skill named later in a message is up to Claude: it usually loads it, but it can also just answer. T3 Code moves such a skill to the front to force it. We do not.

## Decision 6: Always listen, and let Claude's own signals set the status

The first version read Claude's output only right after a user message, and assumed one message gives one answer. That is wrong, and it showed in a real thread: answers appeared one step late, and Claude changed things on a server while the thread said Done. Two things break the assumption:

- Claude starts turns on its own. When background work it started finishes (a long command, a subagent), it is told and reacts.
- A message sent while Claude is busy can be folded into the turn already running, so two messages can get one answer.

So the server does not count messages and answers. It listens all the time and works the status out from three signals in Claude's stream:

| Signal                                                 | Meaning                                        |
| ------------------------------------------------------ | ---------------------------------------------- |
| The main agent says something, or background work ends | A turn is on, until the next `result`          |
| `result`                                               | That turn is over                              |
| `background_tasks_changed`                             | The full list of background work still running |

| Status          | When                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| Working         | A turn is on                                                                              |
| Waiting         | No turn, but background work is still running. The thread lists what Claude is waiting on |
| Needs an answer | Claude is waiting for a yes or an answer                                                  |
| Failed          | The last turn broke off with an error, or the server restarted while Claude was busy      |
| Done            | Nothing going on                                                                          |

While a thread is Working or Waiting, the server also says since when (`since` on the thread, kept in memory only). The clock starts when Claude goes from nothing going on to busy, and starts again after a question to the user is answered. The list shows it as "Working 2m 05s", the open thread as "Working for 2m 05s".

We checked the SDK for a ready-made "running / idle" signal. It exists in the type definitions (`session_state_changed`) but was not sent in a live run, so we do not rely on it.

A Claude process is closed after 10 minutes with nothing going on (no turn, no background work, no open question). The model, reasoning level, context window and fast mode are fixed when a process starts, so a change needs a new process. That would kill whatever the old one is doing, so it only happens when the old one has nothing going on. Otherwise the change waits. The next message to a closed process starts a new one that resumes the same session.

Other rules that follow from listening all the time:

- **Tool cards.** A card keeps what went in and what came out. A tool that only launches background work keeps its card open until that work ends.
- **Subagents.** What a subagent does is saved with a pointer to the card that started it, and shown inside that card.
- **Stop.** Stop asks Claude to wind down, then closes the process. That also kills its background work. Cards that were still open are marked failed. The next message resumes the session.

## Decision 7: Approvals are our own yes or no

Claude always runs in its normal mode, where it asks before any action that is not plainly safe (reading files never asks). It asks through a function of ours, `canUseTool`:

- **Full access** (the default): we say yes right away.
- **Ask first**: a panel pinned above the message box shows what Claude wants to do, with Approve and Decline. The thread goes to Needs an answer until someone answers. A "..." menu holds two rarer choices:
  - **Always allow this session** is a yes that also stops Claude asking about that kind of action. Which actions it covers is Claude's own suggestion, and it can be wider than it sounds: after one file edit it covers all file edits, and also shell commands that only move or delete files in the repository. It lasts as long as that Claude process lives, so after a restart Claude asks again.
  - **Cancel** is a no that also ends Claude's turn.
- **Claude's own questions** (multiple choice) come through the same function and show in the same spot, in both modes. One question at a time. Clicking a choice moves to the next question, number keys pick a choice, and the message box doubles as "type your own answer". On the last question you press Send.

This mirrors T3 Code, with one difference: when Claude suggests no rule for "Always allow this session", T3 allows that whole tool for the session. We treat it as a single yes.

Access is picked in the message box and applies from the next message on. Anyone looking at the thread can answer a prompt.

Tests replay recordings of real Claude sessions (`apps/server/src/fixtures/`). `record.ts` in that folder makes a new one.

## Decision 8: Logins with Better Auth, behind our own routes

Nothing works without a login: no page data, no API route, no WebSocket. Logins are username and password. There is no email anywhere, and no sign-up page.

We use Better Auth, a library that runs inside our server and keeps its data in our SQLite file. It hashes passwords and hands out the login cookie. We did not pick a hosted service (Clerk, WorkOS): every install would need its own account with them and internet access to log in, which fights "one machine, one file".

How it is wired (`apps/server/src/auth.ts` and the top of `server.ts`):

- Only two of Better Auth's own routes can be reached from outside: log in (`/api/auth/sign-in/username`) and log out (`/api/auth/sign-out`). Everything else about accounts goes through small routes of our own, which call Better Auth on the server side. That keeps our rules in one place.
- Better Auth wants an email for every user. We give it a made-up one (`<random>@acocrew.local`) and never show it.
- Its four tables (`user`, `session`, `account`, `verification`) are in `schema.ts` and are migrated by Drizzle like the rest. `user` has three fields of ours: `admin`, `mustChangePassword` and `deleted`.
- The secret that signs login cookies is a file next to the database (`~/.acocrew/secret`), made on the first start.

The rules:

- **First start.** When there are no users, the server makes one admin: username `admin`, password `changeme`. Every thread and every message from before logins becomes theirs.
- **Temporary passwords.** A password the person did not pick themselves (the first admin's, a new account's, an admin's reset) only opens one screen: "Pick a new password". The server refuses everything else with 403 until that is done.
- **The server makes them.** When an admin adds a user or resets a password, nobody types the temporary password. The server makes 16 random characters and sends them back once, in the answer to that admin. Settings shows them in a popup with a Copy button, and the admin passes them on. They are not kept anywhere readable and not sent to anyone else. Once the popup is closed, the way to get a password is to reset again. Only the first admin's `changeme` is a fixed one.
- **Accounts come from admins.** In Settings, an admin can add a user, reset a password, make or unmake an admin, and delete a user. There is always at least one admin, and nobody can delete their own account.
- **Forgot your password?** Ask an admin to reset it. Settings asks "are you sure" first, because a reset logs that person out everywhere.
- **Deleting keeps the name.** A deleted account loses its password, its logins and its username (which can be given out again), but the row stays. So messages it wrote still show who wrote them.
- **Who wrote what.** A message from a person carries their user id (`userId` on the item). A thread keeps who started it (`threads.created_by`) and everyone who wrote in it (`threads.people`).
- **Everyone sees everyone.** The WebSocket's first message carries the list of people (id, display name, username, admin, deleted). A change to anyone is sent to all browsers. There are no per-channel permissions. Which threads a person sees is Decision 11.
- **Picking a new password ends the other logins.** Whoever else was logged in to that account, on any device, is logged out. The browser that made the change stays in.
- **How long a login lasts.** Seven days from when it was last used. Each request hands the browser a fresh cookie when the login was extended.
- **Https only, when told so.** With `ACOCREW_HTTPS=1` the login cookie is marked "Secure": the browser never sends it over plain http, where anyone on the same network could read it and act as that person. This is how to run any copy that people reach through an https tunnel, and `pnpm stable` does. It is off by default, because the server itself only speaks plain http on localhost and cannot tell what is in front of it. While it is on, logging in works over https and on `localhost` only. Turning it on or off logs everyone out once, because the cookie's name changes.
- **Being logged out.** When a login ends (log out, a deleted account, a password reset or change), the server also hangs up that person's open WebSockets. Tabs that are still logged in connect again by themselves. The others ask the server who they are, hear "nobody", and show the login screen. The same happens when any request is answered with "Log in first".

Not built: email, Google login, a "forgot password" link, profile pictures, per-channel permissions, and a limit on login attempts. Better Auth has such a limit built in. It counts per caller address, and behind a tunnel that address has to be read from a header the tunnel sets, which differs per setup. Until that is set up it is off.

## Decision 9: "Needs you" is worked out per person, from what they have seen

The status says what Claude is doing. It does not say whether a given person still has to look. For that the server keeps one more fact per person and thread: the thread's `updatedAt` when they last had it on screen (the `seen` table).

- **What counts as seen.** The thread is open and the browser tab is visible. The browser then tells the server which `updatedAt` it is showing (`POST /api/threads/<id>/seen`), also for everything that happens while it stays open. A thread left open in a tab nobody looks at is not seen until the tab is looked at again.
- **What makes it unseen again.** Anything that changes `updatedAt`: a new message, a status change. Getting its name and switching branches do not change it, so they are not news.
- **The rule** (`needsYou` in `apps/web/src/store.ts`). A thread needs you when you wrote in it, and either Claude waits for an answer (until someone answers), or Claude stopped (Done or Failed) and you have not seen that yet.
- **How it travels.** The WebSocket's first message carries the person's own list (`seen`). When they see a thread, all their open browsers are told (`seen` event), so the phone and the laptop agree. Nobody is told what someone else has seen.
- **Old threads.** The migration marks every thread that existed as seen by everyone, so nothing old asks to be looked at.

We keep it per person on the server, not in the browser's own storage: people use a phone and a laptop, and those would disagree.

Not built: marking a thread as not seen by hand, notifications outside the app, and a count in the browser tab's title.

## Decision 10: Automations are checked once a minute, by the server itself

An automation sends one message in a fresh thread of a repository at set times, for example a daily digest of open pull requests. It never continues a thread. It has a message, a time, the days of the week it runs on, the branch its worktree starts from, and the same settings as a message (model, reasoning level, context window, fast mode, access).

How it runs:

- Once a minute the server looks at every automation that is on. One whose time came since the last look is run. Nothing about past runs is stored for this.
- The first look counts from when the server started. So a run that was missed while the server was off is skipped, not made up for. That is on purpose: ten missed digests are worth nothing. A restart counts as being off: one that lands in the minute after an automation's time skips that run too.
- A time that had passed already when the automation was saved (made, changed or switched back on) waits for its next day. Otherwise saving one at 9:00:40 for 9:00 would say "next run tomorrow" and then run within the minute.
- A run is a thread like any other. It goes through the same code as "Start a thread": a new worktree from the automation's branch, the message handed to Claude, a name from Claude. The thread is started as the person who made the automation, so it is theirs to look at when it is done (Decision 9). That stays so after their account is deleted, until someone deletes the automation. `threads.automation_id` says which automation started it.
- The time is the server machine's own clock. The server tells the web app how far that clock is ahead of UTC, and the web app names it next to the schedule: "Weekdays at 9:00 AM UTC". A reader whose own clock is another one also gets the time on theirs: "(4:00 PM your time)". That hint uses how far apart the two clocks are right now, so around a change to or from summer time it can be an hour off for a few days. "Next run" is worked out by the server and shown in the browser's own time, and is always right.
- If a run cannot start (its branch is gone, or git fails), the reason goes to the server's output. Nobody is told in the app yet.
- A run is seen by whoever sees the automation at that moment: the new thread gets the automation's private or public setting.
- Deleting an automation keeps the threads it started. They just no longer say that an automation started them.
- An automation is private or public, like a thread (Decision 11). Anyone who sees one can change, run and delete it.

Why not something else:

- **Comparing the clock with the time each minute** is simpler, but a look that comes a second late skips that minute, and the run never happens.
- **One timer per automation** has to be set again on every change, and is more to get wrong.
- **The machine's own cron** would need a second place to keep schedules, and a way for cron to log in.

Not built: images and files in an automation's message, raw cron text, and telling someone in the app when a scheduled run could not start.

## Decision 11: A thread is private unless its owner says otherwise

Until now everyone logged in saw every thread. Now each thread is one of two things:

- **Private** (the default): only the person who started it (its owner, `threads.created_by`) and the people the owner shared it with.
- **Public**: everyone with an account.

The rules:

- **One rule, in one place.** `canSee` in `apps/server/src/db.ts` decides: public, or you started it, or it is shared with you. Nothing else on the server decides this on its own.
- **What you may not see does not exist.** The first WebSocket message only carries the threads and automations that person sees. Changes only go to the people who see the thing. Every route about one thread (`/api/threads/<id>/...`) goes through one check first and answers 404 for a thread the person may not see, the same as for an id that does not exist. Opening a thread over the WebSocket goes through the same check.
- **Only the owner shares.** `POST /api/threads/<id>/visibility` sets private or public. `POST /api/threads/<id>/shares` adds or removes one person. It is one person per request so that two changes made close together cannot undo each other. Anyone else gets a 403. Admins have no special view.
- **People it is shared with can do everything else**: read, reply, answer Claude, stop, pin. They cannot share it or change private/public.
- **The list is kept while a thread is public**, so making it private again does not mean adding everyone again.
- **Losing access takes effect at once.** The server tells that person's browsers the thread is gone (`thread-gone`), and a browser that had it open stops getting what happens in it.
- **Sharing is not news.** It leaves `updatedAt` alone, like pinning.
- **Automations** are private or public too, with no list of people. A private one is hidden from everyone but whoever made it. Each run gives its new thread the automation's setting at that moment, so a later change only counts for new runs. Only whoever made an automation can change who sees it.
- **A deleted account's private threads stay hidden.** Nobody inherits them. Its private automations are paused when the account is deleted, because nobody else sees them and so nobody could stop them.
- **Old data.** Every thread and automation from before this is private to whoever started it.

How it is stored: `threads.visibility` and `automations.visibility` (`private` or `public`), and a `shares` table with one row per thread and person. A row has a `role`. There is only one today (`member`). It is there so that a read-only kind of sharing can be added later without changing the tables.

Why a table and not a list on the thread row (which is how `threads.people` is kept): a list has no place for a role per person.

What this does not do:

- It hides threads in the app only. Claude in any thread runs on the same machine with full access, and can read other threads' files. That is the sandboxing question below.
- The "Existing worktree" list comes from git, so it still shows the branch of a private thread's worktree (not its title).
- An attached image is not tied to a thread. Whoever is logged in and has its id (a long random one) can load it. The same goes for sending an attached file along in a message.

Not built: read-only sharing, sharing an automation with named people, and handing a deleted account's threads to someone else. A private thread of a deleted account in which Claude is still busy is not stopped either: it runs until Claude is done.

## Decision 12: The machine's GitHub account is switched in Settings

Claude reaches GitHub through the GitHub CLI (`gh`) of the server machine, and git pushes through it too. `gh` can be logged in to several accounts, and one per host is the active one. Admins switch which one that is in Settings, under "GitHub account". Before, the only way was to ask Claude in a thread to run `gh auth switch`.

Why this and not a terminal in the app: switching accounts was the one thing a terminal was wanted for. A terminal is a much bigger thing to build and to keep safe, and Decision 2 already says a raw terminal is the wrong screen for our users.

How it works (`apps/server/src/github.ts` and two routes on `/api/github`):

- **Listing.** The server runs `gh auth status --json hosts` and passes on three things per account: the host, the name, and whether it is the active one. Nothing else `gh` prints leaves the server.
- **Switching.** The server runs `gh auth switch --hostname <host> --user <name>`, and only for an account that is in the list it just read. Then it tells every connected admin how the accounts are now, so an open Settings screen follows.
- **It is machine-wide.** The switch changes the account for everyone and every thread at once, also for a thread where Claude is working right now. The section says so. That is why only admins see and use it.
- **Also where a thread is started.** The row of pickers on "Start a thread" has one for the GitHub account, after who sees the thread. It is the same switch as in Settings, put where the account matters most: right before Claude is sent off to push or open a pull request. It is still for the whole machine, and each row in its menu says "for everyone". It is only there when there is something to pick: for an admin, on a host with more than one account logged in. On phones it shows only GitHub's mark.
- **No `gh`, no section.** On a machine without the program the server answers "nothing", and Settings does not draw the section at all. With `gh` but nobody logged in, the section says how to log in on the machine.
- **We ask `gh`, we do not read its files.** Where `gh` keeps accounts and tokens is its own business and can change. Its commands are what it promises to keep.
- **Tests run a stand-in program.** `apps/server/src/fixtures/gh.js` answers the two commands the server uses, starting from what a real `gh` 2.93 printed.

Not built: logging in to GitHub or out of it from the app (that is still `gh auth login` on the machine), a GitHub account per thread or per person, and anything for a `GH_TOKEN` set in `~/.acocrew/env` (`gh` then uses that token whatever is switched here).

## Decision 13: People talk to each other in a thread's chat, which Claude never sees

A thread has a second kind of message: what the people in it write to each other. It is for "can you merge this?" and "finance wants dates as YYYY-MM-DD", which Claude should not act on.

- **Kept apart.** Chat messages live in their own table (`chats`), not in `events`, the log of what is said to and by Claude. They are written through their own route (`POST /api/threads/<id>/chats`), which does not know the code that runs Claude. So no bug in one can leak into the other, and the screen is free to show the chat however it likes. Today that is one timeline (see the UI rules). Tabs or a side panel would be a change in the web app only.
- **Who can write and read.** Whoever sees the thread (Decision 11). The chat goes out with everything else in the thread when a browser opens it (the `items` message), and a new message is told to everyone who sees the thread (`chat`), wherever they are in the app.
- **Tags.** `@username` in a message tags that person. The server reads the tags out of the words when the message comes in and keeps them as user ids (`tagged`): only someone else who has an account and sees the thread at that moment counts. The web app highlights what the server kept, so a name that tagged nobody looks like plain words.
- **Taking part.** Writing in the chat adds the person to the thread's `people`, the same list that writing to Claude adds them to. There is one meaning of "takes part".
- **What is new to you** (`listUnread` in `apps/server/src/db.ts`, the only place this is worked out). A chat message is new to a person when it came after the last one they had on screen, and they take part in the thread or the message tags them. The server tells each person how many are new per thread and whether one tags them (`unread`): in the first WebSocket message, and again whenever that changes.
- **What counts as read.** Like Decision 9: the chat is on screen in a browser tab that is visible. The browser then says the id of the last message it shows (`POST /api/threads/<id>/chats/seen`), kept per person and thread in `seen.chat`. Ids only count up, so one number says how far someone has read. Writing a message reads everything before it.
- **Not Claude news.** A chat message leaves the thread's `updatedAt` and status alone. It does not move the thread in the list or make Claude's last answer look new.
- **A tag pops up.** When a message tags you and you are not looking at that thread, a small box says who and what for a few seconds. A click opens the thread. This is in the app only.

Not built: editing or deleting a message, images, reactions, tagging in a message to Claude, notifications outside the app. Someone who loses sight of a thread and gets it back keeps an old count until they reload.

## Decision 14: Other models come through a proxy, with Claude Code still doing the work

Claude Code can talk to models that are not Claude's. A model proxy is a program on the machine that answers like Anthropic's API and passes each call on to another provider. We use CLIProxyAPI, with OpenCode Go in it. Claude Code is pointed at the proxy instead of Anthropic, so nothing else in acocrew changes: same translator, same approvals, same threads.

- **Which model goes where.** Claude's own models (`MODELS` in the shared package) go to Anthropic with the machine's Claude login, as before. Any other model goes to the proxy. The model picker shows Claude's models, then whatever the proxy lists (`GET /api/models`, asked again at most once a minute). The server only takes a model one of the two offers, and only asks the proxy when the model is not Claude's, so a proxy that is away never holds up a Claude thread.
- **How Claude is started for a proxy model.** Its settings point `ANTHROPIC_BASE_URL` at the proxy and fill all three of Claude Code's model slots: Opus and Sonnet with the picked model, Haiku with the "model for side jobs" (Claude Code uses that slot for small jobs of its own). The proxy's key goes in as `ANTHROPIC_AUTH_TOKEN` in the environment of that one process, not in its settings, so it does not show in the list of running programs. Claude Code puts that token ahead of the machine's own Claude login. Fast mode and the 200k/1M choice are Claude's, so they are not offered. Instead each proxy model keeps in view what it really can: the proxy lists that size (from `max-context-length` in its config) and Claude is started with `CLAUDE_CODE_MAX_CONTEXT_TOKENS` set to it. Without it, Claude Code takes a model it does not know for 200K and summarizes the conversation there, while most Go models hold about 1M. The context bar shows the same size. Starting Claude cannot wait for the proxy, so the size is the one the proxy gave last: every message asks the proxy first, and only an automation run right after the server started can find no size yet, and then runs at 200K.
- **Switching.** A thread can go from a proxy model to Claude and back. It is the same as any model change: once Claude is idle, a new process resumes the same conversation. Checked live with DeepSeek, Opus and Kimi in one thread. A changed proxy set-up also reaches an idle thread with its next message.
- **Settings.** Admins set the proxy's address, key and model for side jobs in Settings. It is kept in a `settings` table (one JSON row per kind, here `proxy`). Out of the box: `http://127.0.0.1:8317` (CLIProxyAPI's own address), no key, and `deepseek-v4.1-flash`. The key is never sent to a browser: the page only says whether there is one, and an empty key on save keeps it. The page says whether the proxy answers and how many models it offers, or what it said.
- **How hard each model thinks.** Models do not all have the same levels: DeepSeek V4 Pro has High and Max, Kimi K3 only Max, and the MiMo models none. The level picker shows only what the picked model has, and is not there for a model with none. Switching models keeps the level when the new model has it, and otherwise takes the closest one (the higher one on a tie). The levels come from the proxy: CLIProxyAPI lists each model's levels only when asked the way Codex asks (`/v1/models?client_version=1`), and they are the `thinking.levels` its config names for that model. Only the five levels Claude Code can ask for count. A model whose config names none gets Low, Medium and High from the proxy, and anything above is cut to High, which is why Max never arrived before the levels were named. A level a model does not have is moved by the proxy to the closest one it has.
- **The machine's proxy.** CLIProxyAPI runs as the systemd service `cli-proxy-api` with its config in `~/.config/cli-proxy-api/config.yaml`. OpenCode Go is an `openai-compatibility` entry pointing at `https://opencode.ai/inference/go/openai/v1`. Its list of models and each one's levels come from OpenCode's own catalog of Go (fetched from models.dev). `scripts/sync-proxy-models.py` brings them up to date: run it when Go adds or retires models (`--dry-run` first says what would change). It takes every model the catalog marks as OpenAI-style, tries each other one with a one-token message and takes it only if it answers there, sets the levels the catalog names (its `variants`) and the window (its `limit.context`), and drops models Go no longer has. It needs Python with PyYAML and the `opencode` command. Go wants a session id per conversation in `x-opencode-session`. The config sets it to `$X-Claude-Code-Session-Id`, which the proxy fills in from the request, so each Claude conversation reaches Go with its own id.

Not built: more than one proxy.

## Decision 15: Claude in a thread can start, read and write in other threads

So one thread can hand work to others that people can watch and reply to, instead of subagents hidden inside it. Claude gets four tools: `start_thread`, `list_threads`, `read_thread` and `send_message` (`apps/server/src/tools.ts`).

- **Tools inside the server, not a command line program.** The Claude Agent SDK can run tools in our own process (an "MCP server" made with `createSdkMcpServer`). Each Claude process gets its own set, made for its thread, so the tools know who is asking without any login or token. A command line program would have needed its own way to log in, since every route wants a browser's login cookie. t3code does the same thing over HTTP with a token per session, because it runs several kinds of agents. These tools are provided to Claude threads through the SDK.
- **Whose eyes.** The tools act as the person who owns the calling thread. `start_thread` and `list_threads` stay in its repository, while `read_thread` and `send_message` take any thread id within reach. What a tool gives back shows in the calling thread, so the tools only reach a thread that everyone who sees the calling thread also sees (Decision 11): from a public thread only public threads, from a private one what its owner and the people it is shared with all see. Otherwise anyone who can write in a public thread could have Claude read its owner's private threads into it. A started thread belongs to the owner and is seen by exactly the same people as the calling thread (same visibility, shared with the same people). Claude cannot pick otherwise: fewer viewers would let the new thread reach threads the calling thread's viewers cannot see, and who sees a thread is for its owner to decide. What Claude sends shows as the owner's message.
- **Defaults.** A new worktree from the branch the start screen offers first: the remote's main branch, fetched first so it has the newest commits. Opus 5.5, medium reasoning, 1M, fast mode off, and the calling thread's access: full access, or Ask first from a thread on Ask first. Claude can change each one for a Claude thread, and a change shows in the approval card of a thread on Ask first. Pass `agent: "codex"` to start a Codex thread instead, using Codex’s configured model and context. It still inherits the calling thread’s access unless explicitly changed. `worktree: "this"` starts the thread in the calling thread's own folder, for when someone asks for a new session "in this worktree".
- **Same checks as a person.** Starting and sending go through the same code as the routes (`startThread`, `runner.send`), with the same check that the model is offered. In a thread on Ask first, every tool call waits for a yes like any other action.
- **How Claude knows.** A few lines of instructions come with the tools (the MCP server's `instructions`), and the tools are always loaded rather than hidden behind tool search. In a live run, Haiku told "start a new acocrew session from this worktree" picked `worktree: "this"` on its own.

Not built: telling a thread when one it started finishes, threads in other repositories, marking a message as written by another thread, showing which thread started which, and a limit on how many threads a thread can start.

## Decision 16: Statistics are worked out from Claude Code's and Codex's own logs

Admins have a Statistics page (in the menu under their name, between Settings and Log out). It shows what the machine's Claude Code and Codex would have cost at API prices over the last 30 days: the total, a bar per day, and a row per model. It is the same idea as t3code's usage page.

- **Where the numbers come from** (`apps/server/src/usage.ts`). Both programs keep a log of every session in the home folder (`~/.claude/projects` and `~/.codex/sessions`), with the tokens each model call took. The server reads the log files changed in the last 30 days, one line at a time, and parses only the lines that carry usage. So it counts everything run on the machine, also outside acocrew, which is why only admins see it (`GET /api/usage`).
- **Counting each call once.** Claude Code writes one line per piece of an answer and repeats the answer's usage on each, and a resumed session copies earlier lines into its new file. A call is counted once by its message and request id. Codex sometimes says the same count twice in a row, and a forked Codex session starts with its parent's lines copied in. Both are skipped.
- **Prices** come from LiteLLM's public price list (the one t3code and ccusage use), fetched at most once a day. A cache write kept for an hour is priced at its own, higher price, since Claude Code's log says which ones were. A model the list does not know shows "No price" and adds nothing.
- **Speed.** The first look after the server starts reads everything (about 7GB and 25 to 40 seconds on the main machine). The server keeps what each file said, and reads a file again only when its size or time changed, so the next look takes under a second. What it keeps is about 70MB.
- It is an estimate: a subscription is not billed per token, and the logs do not say which price tier served a call.

Not built: picking another range than 30 days, and a split per person or per thread.

## Decision 17: Codex is a separate, opt-in agent for manual threads

- **Server setup.** Install `codex` on the server’s PATH (verified with `0.160.0`). If the CLI is there when acocrew starts, the new-thread picker offers Codex. It uses the account’s regular Codex setup, normally `~/.codex`, including its login and whatever provider it is configured to use. There are no acocrew-specific Codex settings. Claude is still the default.
- **Thread settings.** The request to start a thread can select Claude or Codex. The app saves that choice and never changes it on replies. `GET /api/models?agent=codex` offers “Codex default” when the CLI is available. New threads leave the model choice to Codex. On resume, Codex restores the saved model and provider from its own history. The existing model list stays for Claude, including its proxy models. Codex picks its own context window and does not use Claude's fast mode. Codex threads start with the first line as their title and can be renamed by hand. Claude's slash commands and automatic titles do not run there.
- **Steering.** A follow-up goes straight to the active Codex turn with `turn/steer` as soon as its ID is known. It can include images and files. If Codex does not confirm delivery, the thread shows an error. The server never replays the message as another turn. Model, effort and speed changes apply to the next turn. Changing access or running `/compact` requires an idle thread. Stop still interrupts the turn.
- **Turns and approvals.** The server sends a prompt to a native Codex process, which handles its own provider routing. It starts a process for each turn, saving the native thread ID so the next turn can resume after a restart. If the server crashed before Codex wrote any history for a newly allocated ID, even if it created an empty file, the next message can start a fresh native session without replaying the previous prompt. An established ID is never discarded automatically. If a previous install used a separate Codex home, its sessions still live there; the standard Codex `CODEX_HOME` setting can point the service back to it. Codex tool cards and messages use the same saved history and WebSocket updates as Claude. acocrew keeps local hooks, plugins, and MCP tools off, and does not pass provider credentials into model-run shell commands. Ask first lets people approve or decline supported requests; it does not support Always allow or Claude's typed question answers. Full access runs without those approval prompts. A restart closes outstanding prompts; they are not sent again. If App Server disappears before it confirms an active turn is over, acocrew reports a cleanup failure instead of claiming Stop succeeded or removing the worktree.
- **Starting from a thread.** The acocrew `start_thread` tool can start Codex threads when asked; leaving the agent out still starts Claude. Codex threads do not get acocrew MCP tools themselves. Automations still start Claude threads. The `send_message` tool cannot send to a Codex thread; send to it from the app.

## UI direction: the Inbox layout

We mocked five layouts (Slack, Topics, Inbox, Board, Focus). Marcho likes the Inbox one, so `apps/web` now holds only that. The other four are still in git history, in commit `d98b9b7`.

What it looks like: three columns, like an email app. Channels on the left, the thread list in the middle, the open thread on the right. On a phone it shows one column at a time.

URLs: `/c/<channel>` for a channel, `/c/<channel>/t/<thread>` for a thread, `/c/<channel>/new/<draft>` to start one (`?kind=automation` to schedule an automation there; without a draft id the address begins a fresh draft), `/c/<channel>/a/<automation>` for an automation, and `/add` to add a repository.

Rules of the UI:

- A channel is one git repository. "Add repository" lets you pick a folder under the home folder of the server machine. Only folders that are git repositories can be added.
- The bottom of the sidebar shows who is logged in. Clicking it opens a small menu with Settings and Log out. On a phone it is at the bottom of the slide-out sidebar.
- The thread list has two filters side by side in one row, each a dropdown with an icon: whose threads (All threads, or Yours: the ones you started or wrote in) and their state (Any state, Needs you, Working, Waiting, Failed, Done).
- A thread that needs you (Decision 9) stands out in the list: a light tint, a bold title, a filled dot, and the reason in words ("Needs you", "Done", "Failed"). A thread Claude is busy in shows a colored dot and for how long ("Working 2m 05s"). Every other thread stays calm: a hollow dot, a lighter title and the time it last changed.
- A repository in the sidebar shows how many of its threads need you, as a number in a colored pill. A small pulsing dot next to it means Claude is busy in at least one thread there.
- A thread in the list shows the people who wrote in it as small overlapping pictures: the first letter of the name, on a color that person keeps everywhere. The first four show, the rest become a number.
- A message shows the display name of who wrote it. Changing your display name in Settings changes it on your old messages too.
- You cannot post a loose message in a channel. Every message starts a thread ("New Thread") or replies inside one.
- A new thread picks where it works, with two dropdowns side by side in a row of their own under "Start a thread". The first one picks between "New worktree" (the default) and "Existing worktree". The second one picks the branch: "from origin/main" for a new worktree, "on some-branch" for an existing one. Both lists can be searched by typing.
- A new worktree is a second working copy of the repository, on its own new branch. It is made with `git worktree add` when the thread starts. The folder is `worktrees/<repository name>/<first 8 characters of the thread id>`, next to the database (so `~/.acocrew/worktrees/...`). The branch is `acocrew/<the same 8 characters>`. If git cannot make the worktree, no thread is started and the message box shows git's reason.
- The branch a new worktree starts from defaults to the remote's main branch (what `origin/HEAD` points at, usually `origin/main`). A branch kept on a remote is fetched right before the worktree is made, so the thread starts from the newest commit there. A repository with no remote defaults to the branch its folder is on. The new branch does not follow the branch it started from, so a push from it does not aim there.
- An existing worktree is any working copy git lists for the repository, the repository folder included. This is for follow up threads. Each one shows its branch and the title of the thread that last worked in it, and the ones used last come first. Two threads in one folder share its files, the same way two terminals would.
- The server only takes a branch or a folder that git itself lists for that repository (`GET /api/channels/<id>/places` is the same list the dropdowns show). The folder is saved on the thread (`threads.path`; empty means the repository folder), and every Claude process of that thread starts there.
- The thread list shows the branch each thread was last on, under its title. Claude can switch branches while it works, so the server reads the branch again every time Claude finishes a turn and saves it on the thread (`threads.branch`). Nothing shows when the folder is on no branch.
- A worktree is removed when the last thread that works in it is deleted (see below). Not built yet: installing dependencies in the new copy (`node_modules` is not there).
- The title "Start a thread" is a dropdown with a second choice, "Schedule an automation". That turns the screen into the one for making an automation: the same message box (without attachments, with `/` suggestions), a time, a button per day of the week, and the branch to start from. The send button says "Schedule".
- The thread list of a repository has three parts, each under a header of the same look that says how many are in it and folds it away: "Automations (2)", "Pinned (4)" and "Threads (12)". When you have threads you did not send yet, a fourth part, "Drafts (1)", sits between Automations and Pinned. Automations start folded, the others open. What is folded is not kept: a reload, or going to another repository, brings the starting state back. Automations, Drafts and Pinned show three rows at most and scroll on their own past that, so that they never push the threads far down. The box is cut off where its fourth row starts, measured from the rows themselves and not from a set height.
- A repository's automations sit on top of its thread list. Each row shows the first line of the message and the schedule in words ("Weekdays at 9:00 AM"). The plus in the header makes a new one.
- Opening an automation shows a page about it: a switch to pause it, its schedule and next run, its message, the buttons Edit, Run now and Delete, and the threads it started. Edit turns the page into the same screen it was made with. Delete asks first.
- A thread that an automation started has a small "Auto" badge in the thread list.
- A thread can be pinned with the pin button in its header (the same button unpins it). A pin is for everyone who sees the thread, not per person, and there is no limit on how many. It is one timestamp on the thread (`threads.pinned_at`), set through `POST /api/threads/<id>/pin`. Pinning is not news: it leaves `updatedAt` alone, so the thread does not show as new to anyone.
- Pinned threads sit in a "Pinned" section between the automations and the rest of the list, the one pinned last first, and are not repeated below. The section is not there when nothing is pinned. The two filters narrow it like the rest of the list. A pinned row has a pin icon on its right that unpins it right there.
- A thread starts out named after its first line. Right after, Haiku gives it a name (an emoji and 3 to 6 words) from its first messages, in the background. Its owner can rename it by hand or ask Claude for a new name from the first 5 messages, the user's and Claude's, in the "..." menu of its header. Neither is news.
- Its owner can delete a thread: on a phone by swiping its row left, with a mouse by the trash button that shows when hovering the row, or from the "..." menu. It asks first. The thread and everything in it (Claude's log, the chat, who saw it, who it is shared with) is deleted for everyone, and Claude stops at once. A worktree acocrew made goes too, with whatever is in it, once no other thread works there. So do its branches: `acocrew/<8 characters>`, and the branch the folder is on if git says it was made after that one (Claude often makes its own). A branch that was there before, like `main`, was only checked out there and stays. The repository folder and a worktree someone made by hand are never removed.
- What you type is kept until you send it, in this browser only (it is not sent to the server, so not on your other devices). That goes for a new thread (the words, the attached images and files, and everything picked) and for a reply in a thread. It is still there after you look at something else, and after a reload.
- A thread you began and did not send is a row in a "Drafts" part of the thread list, between Automations and Pinned: a pen, its first line and "Not sent yet". The part is not there when there are no drafts, and shows three rows at most like the other two. There can be several drafts per repository, the newest first, and the two filters leave them alone. The row opens it again, and its X throws it away. The plus button always begins a fresh one. A thread with a reply you did not send has the same pen in its row.
- A draft counts while it has words or something attached. What was picked alone does not make one. Sending takes it away, and a send that failed leaves it. Drafts belong to whoever logged in last on that browser: when someone else logs in there, they are cleared.
- A new thread and a new automation pick who sees them, with a dropdown next to the branch: Private (the default) or Public. On an automation only whoever made it gets that dropdown.
- The header of a thread has a Share button for its owner. It opens a small panel: Private or Public, the people it is shared with (each with a remove button), and a box to find and add people. Every click is saved right away. Everyone else sees a lock or a globe there instead. On phones the panel is as wide as the screen.
- A private thread or automation has a small lock in the list.
- The message box has a model picker, a reasoning picker, a context window picker (200k or 1M), a fast mode picker and an access picker (Full access or Ask first). A new thread starts on medium reasoning, 1M and fast mode off. A picker is only shown for models that have that setting. While Claude is doing something, the box also has a Stop button.
- In every message box, Enter (with or without Shift) starts a new line. Cmd+Enter on a Mac, or Ctrl+Enter elsewhere, sends. On a phone that means Enter never sends: the send button does. Hovering the send button shows the keys.
- Typing `/` in the message box opens a list of commands and skills right above it. It narrows as you type (later in a message only to names that start with what was typed, so a path like `/docs` is left alone). Arrow keys move, Enter or Tab picks, Escape closes, and a row can be clicked or tapped. Picking puts `/name ` into the box as plain text. While the box is answering a question from Claude, nothing is suggested.
- Cmd+K or Ctrl+K opens message search for the current repository. The magnifying glass in the thread list does the same. Type one or more words, use the arrow keys to pick a result and press Enter to open it. The final word can be incomplete. An older match opens with nearby messages from `GET /api/threads/:id/items?around=` while the thread stays subscribed to live updates. “Jump to latest” returns to the end.
- A thread shows one timeline: what was said to and done by Claude, and between it, by time, what people wrote to each other (Decision 13). A chat message has a blue tint and says "People only". A row of three choices under the header shows Everything, only Claude, or only People.
- Where the day changes in a thread, a line with a pill says which day it is: Today, Yesterday, or the date (with the year when it is not this year), on the reader's own clock. While you scroll, the pill of the day you are reading stays at the top, and the next day's pill pushes it away, like Slack. It is plain CSS (`position: sticky` inside one section per day), with no scroll code.
- Above the message box a switch says who the next message is for: "To Claude" (the box as it was) or "To people" (a plainer box: words and tags, no model pickers, no attachments, no `/` commands, with a blue send button). What is typed there is kept until it is sent, like a reply to Claude.
- Typing `@` in the "To people" box, or pressing its @ button, opens a list of the people who can see the thread. It is the same list as the one for `/`, with the same keys. Picking puts `@username ` into the box. The message then shows the person's display name, in orange when it is you.
- Chat that is new to you shows as a count next to the thread's title in the list, and makes the title bold. When one of the messages tags you, the count is orange with an @ and the row is tinted like one that needs you. In the sidebar a tag counts toward the repository's number, and other new chat shows as a small blue dot.
- In the thread, a "New" line sits above the first chat message you had not seen when you opened it. While the timeline is set to only Claude, the chat is not read, and the People choice carries the count.
- Under the last thing in a thread is a small bar that says how full Claude's context window is, like "19K / 200K". The first number is what Claude's latest call took: everything it read for that call plus what it wrote. Claude says so at the end of every call (the `message_delta` of the stream), so the bar also moves in the middle of a long turn. Only the main conversation counts, a subagent has its own. The total at the end of a turn is not used, because it adds up all the calls of the turn. The number is kept on the thread (`threads.context_used`), and a new one is not news. The second number comes from the thread's settings: 1M when the model has that window and it is picked, otherwise 200k. When Claude summarizes the conversation (on its own when it gets long, or after `/compact`), a note says so with the two sizes Claude itself names, like "Context went from 181K to 12K", and the bar drops to the second one. That one leaves out Claude's instructions and tools, so the bar goes up a little with the next answer. Notes and errors are written in the same size as an answer and have the same copy button under them. A thread that Claude has not answered in since this was built has no bar.
- The 1M context window is asked for with `[1m]` after the model name. Leaving that off is not enough for 200k: in a live run the newer models still got 1M. So 200k also sets `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for that Claude process. Fast mode is the `fastMode` setting, and it only really runs if the Claude account has extra usage switched on.

- Claude's answers are shown as formatted text (bold, lists, tables, code blocks with colors and a copy button). We use Streamdown for this, a markdown renderer made for AI chat: it copes with half-written formatting while the answer is still streaming in. Your own messages stay plain text, so what you type shows exactly as typed.
- Hovering a message (yours or Claude's) shows a copy button at its top right. It copies the message as it was written, so Claude's answers come out as markdown. Phones have no hover, so the button does not show there.
- Color names in the CSS follow shadcn/ui (`background`, `foreground`, `muted`, `border`, `primary` and so on), because Streamdown expects those names. The colors themselves are set once in `:root` in `apps/web/src/index.css`.

Not built yet: removing a repository, diagrams (mermaid), and showing images that live in the repository.

## Not decided yet

- How each thread's agent is kept away from other threads' files (sandboxing).
