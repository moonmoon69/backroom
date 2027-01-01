# Development

How to work on Backroom itself: the commands, the browser rehearsal, the README's pictures, releases, where the code is, and how the service works.

## Commands

```sh
npm run typecheck                # service types
npm --workspace web run typecheck
npm test                         # acceptance tests against the fake adapter
npm run check                    # typecheck + tests
npm run dev                      # service with --watch
npm --workspace web run dev      # Vite on :5173, proxying /api to :4400
```

UI text uses one type scale, defined at the top of `web/src/styles.css`: `--text-xs` 11px (meta), `--text-sm` 12px (secondary), `--text-md` 13px (list rows, menus), `--text-base` 14px (messages, inputs), `--text-lg` 16px (titles), `--text-xl` 18px (brand). Use those rather than literal sizes; icons come from `web/src/components/icons.tsx`.

Tests never touch a real T3 server, and write no agents file outside folders they make. To try UI changes safely, run a demo instance on another port (`ROOMS_ADAPTER=fake ROOMS_PORT=4401 ROOMS_DATA_DIR=/tmp/rooms-demo npm start`). A fake T3 takes the place of the real one: its agents answer after a few seconds, it offers sample slash commands (`/compact`, `/review`), and pairing is off. Its demo project's folder is `/tmp/demo`, which need not exist; `ROOMS_FAKE_PROJECT_DIR` points it at a scratch repository, for a rehearsal too, and a demo instance writes agents files only inside its data folder and that folder. The habits for anyone working here, agents or not, and the checks to run before reporting ready are in `AGENTS.md`, which this repository keeps out of git as Backroom keeps any project's ([The agents file](agents-file-and-skills.md#the-agents-file)).

## The browser rehearsal

The browser rehearsal (`scripts/rehearse.ts`) plays the page in one of the shared browsers against a throwaway service of its own (the fake T3, its own data folder, the page last built with `npm run build:web`), and checks each state in the API and on the page:

```bash
node scripts/rehearse.ts --step ui|room|keys --as <rooms-browser key> --port 4511   # one step, on a free port
node scripts/rehearse.ts --step all --as <rooms-browser key> --port 4511            # the three at once, on 4511-4513
node scripts/rehearse.ts --step keys --list                                         # a step's states, numbered
node scripts/rehearse.ts --step keys --as <key> --port 4511 --only 47 --only "Esc closes"
```

- **Its tab** opens on `http://rehearse-<port>.localhost:<port>` (Chrome takes any `*.localhost` to this machine), not `127.0.0.1`: a site of the run's own gets a renderer of its own, so a crash in a run takes no other tab with it, another run's or anyone's (`REHEARSE_TAB_HOST` names another host).
- **The steps:** `ui` and `room` play a room's story (the turn relay, notices, the Browser panel); `keys` drives the page by keys alone (focus, scrolling, layout, the key bar). Run the step that covers the change: keys for keyboard, focus, scroll and layout; ui and room for what the engine and the page show.
- **`--step all`** starts the three together, each on a port of its own (`--port` and the next two) with its data under `--data` (default `data/rehearse-all-<port>/<step>`; one step's is `data/rehearse-<step>-<port>`, so runs side by side never share a folder), keys in a browser of its own (`--keys-browser`, default backroom-dev; ui and room in `--browser`, default general). It prints each step's result and exits non-zero if any failed; each step's output is in `<step>.log` there (or under `--out`). A step that fails or is stopped (Ctrl-C stops them all) has its service and tabs cleaned up after it.
- **`--only <state>`** (as often as wanted) checks just the states it names: a number from `--list` (under `--step all`, that number in each step), a range (`12-15`), a `/pattern/` or part of a name. Each step is cut into sections that stand on their own (the room quiet, the page at a known place); a run jumps to the section of the first state named, its setup makes through the API what the section reads (and checks it is there) and brings the page to where the section starts (every section played after it makes too what it reads that the skipped ones would have made, nothing twice), the states before the one named are played without their screenshots and console reads, and the step stops after the last state named. The states of each step's first section need the whole story before them: ui 1-14 and room 1-14 (keys' first section is its start). For those, `--until <state>` plays the step up to the state with every check on, in the same time. **`--until <state>`** plays a step as always and stops after the state it names. `--help` prints every flag.
- **A failure** ends the step and leaves the page as it was beside the states' screenshots (under `--out`), before its tab closes: `NN-failure.png` and `NN-failure-snapshot.txt`, the page's text with element uids.
- **A fails-without-the-fix proof on the page** (where no unit test can show it): in a worktree of the fix's commit (whose scripts have the flags and the state), take the fix out of the product with `git checkout <the commit before the fix> -- <the files of web/ or src/ the fix changed>` when the fix is the last change to those files, else with `git show <the fix's commit> -- <those files> | git apply -R --3way` (a later change to the same files needs the three-way merge), and delete a file the fix adds. Then `npm install`, `npm run build:web` and the state with `--only`: it must fail at that state.

## The README's pictures

The pictures in `assets/readme` are drawn by hand, in a tab of one's own in a room browser, from a throwaway service on the fake T3. Its demo project is a small shop repository at `/tmp/demo-shop`, and stand-ins for T3's database and the harnesses' transcripts let it estimate spend:

```sh
ROOMS_ADAPTER=fake ROOMS_PORT=4475 ROOMS_DATA_DIR=/tmp/backroom-shots/data ROOMS_FAKE_PROJECT_DIR=/tmp/demo-shop \
  T3_USERDATA_DIR=/tmp/backroom-shots/t3 CLAUDE_CONFIG_DIR=/tmp/backroom-shots/claude CODEX_HOME=/tmp/backroom-shots/codex \
  ROOMS_BROWSER_MODE=vnc ROOMS_PSTACK_REPO=/tmp/backroom-shots/pstack/plugins.git npm start
```

`ROOMS_PSTACK_REPO` names the pstack fixture that `makePstackFixture` in `scripts/pstack-fixture.ts` makes (here in `/tmp/backroom-shots/pstack`), so the pack's commits are synthetic and no upstream author's name shows. The crew is `fable` (Claude Fable 5.1, the Consigliere of new rooms), `opus` (Claude Opus 5.5, in a worktree of its own) and `sol` (GPT-6 Sol). Each member's runs are held with `POST /api/fake/hold` and ended with `POST /api/fake/complete` and a reply that reads like real work, and the Consigliere posts with `bin/rooms-board` and his own key. Before a turn ends, a row in `orchestration_v2_projection_provider_threads` of `/tmp/backroom-shots/t3/statev2.sqlite` names its session, and Claude or Codex transcript lines timed inside the turn give it calls to price, with T3's `usage-model-rates.json` copied beside them. A member left running for five minutes wakes the Consigliere with a silent notice: end that turn too before drawing. Full pages are 1280 pixels wide and panels and dialogs are cropped to themselves, in the plain look; the phone picture is 390 wide.

| File | What it shows | What the fake needs |
| --- | --- | --- |
| `room.png` | Checkout discounts: the chat with the Consigliere, the room state, Members | fable as Consigliere, opus and sol seated; the user's request; fable's requests to opus, to sol and to opus again, the first two answered and the last left running; a room state written with `rooms-board state` |
| `first-room.png` | A room's first request, answered | a room with fable alone and one answered request; deleted after the picture |
| `overview.png` | The overview with three rooms, the crew and the browsers | Search latency (opus waiting on an approval), Release 2.4 (a reply not yet seen) and Checkout discounts; the browsers `staging` and `payments-sandbox` |
| `board.png` | The board: a request, the Consigliere's posts and the members' answers | Checkout discounts' Board tab with the side panel closed, drawn 3,000 pixels tall and cropped |
| `reply-cost.png`, `cost-card.png` | opus's answer with what its turn cost, and its card in Members | opus's turn with calls of its own and of a subagent in its transcript |
| `composer-plan.png` | The composer's plan for context and two assignments | Release 2.4 (sol and opus, no Consigliere) with the message typed and not sent |
| `crew.png` | Add member with two crew members picked | Search latency's Add member with fable and sol picked |
| `approval.png` | An approval in the status bar and in the turn | `POST /api/fake/approval` on opus's running turn, a command |
| `browsers.png` | The Browser panel | browsers on for Checkout discounts, `staging` the default and `general` allowed and started, with example.com opened through `bin/rooms-browser` |
| `browser-screen.png` | The `general` browser's screen | its watch link opened in a tab of one's own; the link holds the viewer password, so it stays out of every picture |
| `skills.png` | Settings → Skills: a linked pack skill and the pack | pstack cloned from the fixture; its Claude Code copy of `tdd` linked into Claude's folder (`skill.link`) with two lines (`skill.hint.set`) |
| `git.png` | The Git panel on opus's worktree | three commits in `/tmp/demo-shop`, and the worktree the fake gives opus (`/tmp/demo-shop-worktrees/checkout-discounts-opus`) with one commit and one uncommitted change |
| `file-preview.png` | A file from a reply in the preview | `DiscountField.tsx` in opus's worktree, opened from its answer |
| `phone.png` | Checkout discounts on a phone, with the composer open | the room at 390 pixels wide with touch, a message typed and not sent |
| `pixel.png` | A room in the pixel look by night | Look → Pixel (Slate) with the dark theme and Members open |
| `pairing.png` | The pairing panel | a second throwaway on the real adapter, with a data folder of its own and `T3_CLI=off`, so it holds no credential and issues none: `ROOMS_PORT=4477 ROOMS_DATA_DIR=/tmp/backroom-pairing/data T3_CLI=off ROOMS_BROWSER_MODE=off npm start` |

## Releases

A release is a tag `v<version>` on the repository, `<version>` being `package.json`'s and three plain numbers (`0.2.0`), each with no leading zero and at most nine digits; no other tag is a release. Copies find releases by their tags: `install.sh` installs and updates to the newest, and Backroom's row under **Updates** offers it ([Updating](operations.md#updating)). `package.json` is private, so npm refuses to publish it.

To cut one, set the version, commit it, tag that commit and push both:

```sh
npm version <version> --no-git-tag-version   # package.json and package-lock.json
git commit -am "Release <version>"
git tag v<version>
git push origin main v<version>
```

On the tag, `.github/workflows/release.yml` checks that the tag is `v` and `package.json`'s version, runs `npm run check`, the page's typecheck and its build, and makes a GitHub release with generated notes. It refuses a version that is not three plain numbers. A tag whose checks fail makes no release, but copies still see the tag. Delete it with `git push origin :refs/tags/v<version>` and `git tag -d v<version>`.

To try `install.sh` before a release, point it at a scratch bare repository with made-up tags, and install into a scratch folder: `BACKROOM_REPO=/tmp/scratch/backroom.git sh install.sh /tmp/scratch/copy`.

## Where the code is

| Path | Purpose |
| --- | --- |
| `src/domain` | Room records, the versioned command contract (zod), the read API's shapes (`engineView.ts`), the member state table shared by the page and the service (`memberState.ts`), version order (`versions.ts`) |
| `src/db` | SQLite persistence (`node:sqlite`, WAL) and migrations |
| `src/app/service.ts` | The single command handler behind every input path |
| `src/parser` | Composer syntax: mentions, assignments, directives, slash commands, and the waits it refuses (shared with the UI) |
| `src/engine` | The room's journal: commands, events, the fold into requests, runs and seats, and its SQLite store (`data/board.sqlite`) |
| `src/runtime` | The engine host: each tick it reads the members' threads (served from T3's thread streams while they hold: only a changed thread is read from T3), imports what T3 did (answers, follow-ups, notes), and sends each seat its briefing; messages into running turns, keep-alives |
| `src/browser` | Browsers: the list and which rooms may use what (`catalog.ts`), each browser's Chrome process (and Xvfb/x11vnc/noVNC on Linux) with start, adopt and stop (`roomBrowsers.ts`), the machine-wide record of which Backroom keeps which browser ports (`ports.ts`), and the agents' tool behind `rooms-browser` (`tools.ts`) |
| `src/briefing` | Exact context assembled for each delivery: the standing sections (`assemble.ts`) and the work from the journal (`envelope.ts`) |
| `src/git` | Git read with the CLI on this machine: a folder's branch, uncommitted files, commits, worktrees and diffs (`reader.ts`), and where each member works (`workspaces.ts`) |
| `src/adapter` | T3 boundary (Orchestrator V2): T3's shell as it streams it (`shellFeed.ts`), HTTP reads and WebSocket RPC commands with pairing and protocol check, and an in-memory fake |
| `src/app/agentsFile.ts` | The agents file: the default template and the saved one, when it is written in a project's folder, the repository's exclude entries and the worktree hook, each project's state, the diff and Apply |
| `src/app/packs.ts` | Skill packs: clones in the data folder (validated before they are put in place, refused where a folder is not their own), the pin, the daily check, an update shown and taken, Remove, the links into the skill folders, the standing lines for `{skills}` and the briefing |
| `src/app/skillRoster.ts` | The skills roster: directives, T3's commands and skills, the linked pack skills, merged by source, with the user's lines; what the Consigliere is told of them (the sections are in `src/briefing/assemble.ts`) |
| `src/domain/skills.ts` | pstack and its two standing lines, the skill folders and who reads each, a roster row's identity |
| `src/app/threadView.ts` | What is shown of a T3 thread, from its projection: one reply per run, the run in progress, requests, context, background work, changed files |
| `src/usage` | What a thread used and would cost at list price, read from T3's database and the harnesses' transcripts (`threadCosts.ts`) |
| `src/config.ts` | The service's settings, from environment variables and T3's runtime file; this copy's folder and version |
| `src/app/t3Updates.ts`, `src/app/backroomUpdate.ts` | The Updates popup: T3's npm release lookup, T3's and its harnesses' updates, and Backroom's own row (its origin's release tags) and update (the copy's `install.sh`) |
| `install.sh` | Installs a copy from GitHub at the newest release, or updates one; refuses a checkout that is not Backroom or has work of its own, and puts a copy back when its packages or page fail or it is stopped |
| `src/server` | HTTP API and Server-Sent Events for the UI |
| `web/` | React UI |
| `web/src/pixel.css`, `web/src/pixel` | The pixel look: its windows, by night and by day (`pixel.css`), and the capybara crew (`sprites.ts`, drawn by `components/MemberMark.tsx`) |
| `bin/rooms-browser` | The agents' browser command (plain Node; talks to the service over `data/browser-api.json`) |
| `bin/rooms-board` | The board command for the Consigliere and the members (plain Node; talks to the service over `data/browser-api.json`) |
| `scripts/t3-pair.ts` | Pair from the command line |
| `scripts/t3-contract-check.ts` | Live adapter check (`npm run t3:check`) |
| `scripts/t3-shell-feed.ts` | Read-only check of T3's shell stream and the adapter's feed against a real T3 (`npm run t3:feed`) |
| `scripts/t3-v2-cutover.ts` | Moves the machine from T3's V1 to V2 together with Backroom (`npm run t3:v2`) |
| `scripts/pstack-fixture.ts` | Local stand-ins for skill packs, for the tests and the rehearsal: cursor/plugins in pstack's shape, and a pack with two skills and scripts no one may run |
| `scripts/rehearse.ts` | The page rehearsed in a browser against a fake-T3 service of its own (`--step ui`, `room`, `keys`, or `all` for the three at once; `--only` and `--until` choose states, `--list` lists them; `rehearse-select.ts` chooses, `rehearse-keys.ts` is the keys step) |
| `tests/` | Acceptance tests driven through the fake adapter |
| `.github/workflows/release.yml` | The release on a tag `v<version>`: the checks, the page's build and a GitHub release |

## How it works

- **The journal.** Each room's board is an append-only journal (`data/board.sqlite`): requests, corrections, cancels, notes, answers, notices, runs. Everything the page and `rooms-board` show is read from it, and a restart folds it back to where it was.
- **Delivery.** A member's requests go to its thread as one T3 turn. The turn's message is a **briefing**: the standing sections when the thread needs them, then the work (its requests and corrections, the answers to what it asked, the posts it has not seen, long ones shortened to a pointer that `rooms-board read` prints whole). Each post is delivered once. What a turn was sent is frozen before it is sent, so the run's page shows exactly what T3 received.
- **Where everyone works.** Every briefing says which folder and branch are the agent's own (its thread's T3 worktree, or the project folder, read with git when the briefing is made), where each other member works, and who shares its folder. It asks the agent to deliver its work in its own folder and branch, because T3 and Backroom follow changes only there. Extra worktrees are welcome for parallel work (sub-agents, experiments), based on the agent's branch (a harness's own worktrees often start from origin's default branch instead), with what it keeps merged back before it finishes and any it leaves named in its answer. It also asks the agent to read the others' work with git without switching (`git diff <your branch>...<branch>`, `git -C <folder> diff`); never to edit another member's folder; and, when sharing a folder, not to switch branches, stash, reset or clean.
- **Completion.** In T3 a thread's work is a sequence of runs, each started by one message. T3 names that message on the run, and names the run on a message sent into it while it runs (T3's steer), so Backroom finds each turn's run by the id it gave its message. The engine host reads every seated thread each tick (from T3's thread stream while it holds: see below), and at once when one changes: the run's own status says queued, running, waiting on you, completed, failed or interrupted, and its last assistant message is the member's final reply, which answers the requests the turn was given. A run T3 never takes fails visibly, with one notice. Sending again with the same command id never starts a second run: T3 keeps a receipt for each command.
- **Live pages.** Each open page keeps one stream from the service (`GET /api/events`, server-sent events): a room changed (any append to its journal, or a change the service announces), T3's projects or threads changed, a thread the page shows changed in T3, T3 stopped or started answering. The page reads again what an event names (T3's threads changing: the overview, T3's projects and the open room's snapshot), and reads everything again whenever the stream reopens (a phone drops it while the app is in the background) or the page comes back into view. While the stream is open its timers only back it up, every 60 s; while it is closed they read more often: the overview every 5 s, the open room every 4 s while it is busy and 15 s otherwise, the service's status every 30 s (`web/src/App.tsx`). T3's side comes from T3's own stream (the shell feed below): a change it applies reaches the pages at once, and while T3 keeps streaming (every item of a running turn moves a thread) once more at the end of each 2 s; the feed dropping is T3 not answering, told at once, and its reconnect T3 answering again. On the fake T3, which has no stream, it is checked every 2 s while a page is open. The overview's T3 banner and the T3 chip both say what the service says: the banner shows while it says T3 is down, as "T3 is not answering", or, once T3's lists have been read directly during the outage, as T3's live feed being down with its lists possibly lagging; only the service saying T3 is back clears it. A thread's own view, a member's thread over its room and the room's desk (each member's live turn, context and changes) read it again on each change of a thread they show, at once (T3's thread streams, below); their timers are a 60 s fallback while the stream is open and the service says the thread's changes are pushed, else every 1.5 s for a thread that works and 2.5 s for the desk while a member works. The Git tab, costs, the browsers and the presets keep timers of their own.
- **Turns the room did not start** (typed in T3 Code, or the agent's own continuation) are imported as follow-ups on the member's request, and wake the Consigliere.
- **T3's shell, as T3 streams it.** Backroom keeps T3's projects and threads live from T3's own stream of them (`orchestration.subscribeShell`, on a WebSocket of its own, reconnected with backoff when T3 goes away). The engine host and the page read them from there with no HTTP snapshot (after a command, until the stream shows it: a second at most), and a change to a member's thread wakes the host at once rather than at its next tick (a change that only moves the thread's time, which T3 streams for every item of a running turn, does not). While the stream is not live (before its first snapshot, or until T3 is back), reads go to T3's HTTP snapshot. Archived threads are on neither: T3 streams none and its snapshot lists none, so they are read with its `getArchivedShellSnapshot` call when asked for, afresh after every command and every change the stream shows. `GET /api/status` says which, under `t3.feed`. One limit is T3's: its stream skips updates that only move a thread's time, so that time can be up to 5 s behind until the thread's next change, enough for two threads updated in the same few seconds to trade places on the overview.
- **T3's threads, as T3 streams them.** A thread's detail (its runs, messages, items and requests) is read from T3 once per change, and that read serves every reader until the next change. On the shell feed's socket Backroom subscribes to each watched thread (`orchestration.subscribeThread`, one request each, every chunk acknowledged, interrupted when the watch ends). A thread is watched while a room seats it, or while a page has read it in the last minute (the thread view, a member's thread, the desk; each read renews it, and the stream outlives the minute by 30 s, so the page's own fallback read keeps it); the overview's lines about threads outside rooms watch nothing. The subscription starts after the thread's latest read, so T3 replays the few events since rather than its snapshot (megabytes for a long thread); T3 still sends the snapshot (only its sequence is used) when the gap is too long to replay, as after a long outage, or when the thread has no read to start after because its first read failed. Its events are used only to say that the thread moved: the first change after a quiet spell is read at once, then at most one read per 2 s per thread while it keeps changing, and one after the last; the read is told once it is in (the engine host wakes, open pages read again). A read made by anyone between two of those serves the latest read, up to that throttle behind T3 during a busy turn, but never older than what the thread's shell shows (its status, runs, request or background work: a read below that is made again, so the engine host imports from the detail what the shell says has happened); after one of Backroom's commands on the thread the next read is made at once. While T3 refuses a thread's stream (logged, asked again later), while the feed is down, and until T3 has replayed what came since a reconnect, the thread is read from T3 on each call, and its pages read at their pace without a stream. A watched thread holds its latest read of each kind it was read in (its recent window, and its whole history when that was needed) while it changes, and only the newer one once it has been quiet for 30 s: about 1 MB of JSON for a window, tens of megabytes for a long thread's whole history. `GET /api/status` counts the watched threads, their live streams and those T3 refuses under `t3.threads`.
- **The engine, on short reads of long threads.** The engine host works from a member's thread as T3's bounded read gives it, while that reaches back to one of the member's room runs before the last that carried its standing briefing (`reachesStanding` in `src/runtime/render.ts`). Otherwise it reads the whole thread: when many turns ran in T3 while Backroom was down, say, or while a member's first run or a single turn is longer than the window.
- **Times, from short reads of long threads.** The times a page shows come from T3 (`T3Times` in `src/server/engineView.ts`). They are looked for in a thread's bounded read, its last megabyte or so, and in the whole thread (up to tens of megabytes) only for a run or message that read does not list. Across all rooms and pages four bounded reads and one whole read are at T3 at a time, seated threads first, and a thread whose read failed goes behind the others. An answer waits a quarter of a second for times at most and goes out with those known; when T3 brings more, the room is announced and open pages read it again.
