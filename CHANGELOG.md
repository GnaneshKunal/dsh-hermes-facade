# Changelog

Notable changes to dsh-hermes-facade. Version headings correspond to releases; unreleased
changes accumulate at the top. Format follows [Keep a Changelog](https://keepachangelog.com).

## [Unreleased]

## [0.6.0] - 2026-12-27

### Added

- **Watch, stop and steer subagents (Hermes listener).** While a chat's subagents work, Hermex
  2.6 lists them with their latest output, and can stop one or send it a message. The session
  list marks chats whose subagents are working.
- **Side questions with `/btw` (Hermes listener).** The answer comes from a side copy of the
  chat, so the chat itself is untouched, even mid-turn. The copy can only read files and search,
  whatever access the chat has. DSH keeps it loaded, so a chat asked a side question can be
  deleted only after DSH restarts. Needs DSH 0.4.
- **Delete a chat (both listeners).** Deleting is permanent and takes the chat's subagent and
  side chats with it, as in DSH. A chat that is working, or has a subagent working, is refused.
  So is one used since DSH started: DSH 0.4 keeps it open until it restarts.
  Needs DSH 0.4 and its default file storage; the SQLite storage cannot delete.
- **What fills the context (Hermes listener).** Tapping the context ring in Hermex 2.6 shows the
  tokens of the system prompt, the tools and the conversation. DSH does not count single files,
  so none are listed.
- **A tool row shows the image it read (Hermes listener).** Expanding a `read_image` call in
  Hermex 2.6 shows the picture, live and after reopening the chat, including one read inside a
  `run_code` program. Only files the app may download are offered. Screenshots and other images
  DSH keeps only as attachments are not shown yet.
- **Large videos play and save (Hermes listener).** `/api/fs/download`, `/api/media` and
  `/api/file/raw` serve single byte ranges, which Hermex 2.6 uses to stream a video, and
  stream files over 64 MiB from disk where they answered `413 File too large`. The folder and
  credential-file checks are the same, and the opened file is checked again before a byte is
  sent.

### Changed

- **Side chats are left out of the chat list**, as in DSH's own sidebar.

### Fixed

- **Your last message no longer appears twice when a subagent reports back (Hermes listener).**
  DSH starts a turn by itself then, and Hermex took your previous message for its prompt.
- **Search finds message text again on DSH 0.4.** DSH 0.4 replaced `session/search` with the
  streamed `session/searchStream`, so search matched only titles and ids, with nothing but a
  log line to show for it. The new endpoint is used, and the old one on DSH 0.3 and older. A
  search still running after 5 seconds answers with what it has found.
- **Branching from a message keeps the chat up to that message.** The app's message count was
  sent to DSH in a field it ignores, so every branch started from the latest finished turn. The
  count is now resolved to the DSH event to cut at, and one that names no message is refused.
- **Tests check the facade's calls against the installed DSH**, so a method DSH removes or an
  argument it ignores fails them. They are skipped where DSH is not installed, as in CI.

## [0.5.1] - 2026-12-19

### Fixed

- **Images attach from clients that send them over the socket (Hermes listener).** They call
  `image.attach_bytes`, which answered "method not found"; only Hermex's
  `POST /api/chat/image-upload` worked. The image now waits for the chat's next message and
  reaches the model with it. `image.detach` drops one removed before sending. PNG, JPEG,
  WebP and GIF up to 25 MiB.

## [0.5.0] - 2026-12-17

### Security

- **Nothing in the state directory signs anyone in.** A bot asked to reach another
  bot read `~/.dsh/hermes-facade/secret`, the key that signed every login cookie,
  and minted a login of its own. Cookies are now random tokens; only their SHA-256
  and expiry are stored (`sessions.json`, 0600). The listeners' internal token,
  also a full login, is now random per process and never written. Both old files
  are deleted on start, so **every phone, watch and browser must sign in again
  once**. Logout now ends a session on the server, on both listeners.
- **The first-run password reaches the terminal, and a lost one can be replaced.** Under
  DSH the `FIRST RUN password` line went to the plugin logger, which `dsh web` does not
  print, so a new password was made and lost with nothing to sign in with. It is now
  written to stderr. `npm run set-password` stores a new one (random and printed once,
  or read from stdin), and the facade uses it from the next sign-in without a restart.

### Added

- **Spoken replies (Hermes listener).** With Redde's Settings → Voice → Hermes, replies are
  read by a speech model on one of DSH's own providers, with the key DSH already holds for
  it: by default OpenRouter's `qwen/qwen-audio-3.1-tts-flash`, voice `Emily_v3.1`. With DSH
  0.3's read-aloud plugin, DSH's DeepSeek voices can be chosen too.
  `/api/audio/speak-stream` streams PCM as it is made and `POST /api/audio/speak` answers a
  WAV. `speechProvider`, `speechModel` and `speechVoice` set the defaults. The text of each
  spoken reply goes to the chosen provider. Before this, the speech socket was answered as a
  chat socket, and Redde waited for audio that never came before using its built-in voice.
- **A Hermes Facade page in DSH's Settings.** Redde has no picker for this voice, so this page
  picks the provider, model and voice and plays a sample; `/voice` in a chat does the same.
  OpenRouter lists the speech models the key may use; for a provider that lists none, the
  names are typed. A choice is tried first and kept only if it speaks. The plugin is now
  mounted as `dsh-hermes-facade`, its package name, because DSH finds a plugin's page by
  that name. Restart DSH after updating.
- **`message_agent` (Hermes listener).** When you @mention a bot, Hermex tells the
  agent to use `message_agent`, a Hermes host tool DSH does not have. The facade now
  registers it as a DSH tool. A message starts a turn in the target bot's chat
  "Messages from @<sender>" (one per sender, reused), with the bot's soul, and names
  the call that answers it. An answer may go only to a chat that wrote to the
  answering one, and a chat may send six messages per ten minutes. Before this, an
  agent asked to reach a bot had no honest way to do it, and one forged a login to
  the gateway instead.
- **Fast through dsh-openrouter-plus (Hermes listener).** With
  [dsh-openrouter-plus](https://github.com/GnaneshKunal/dsh-openrouter-plus) installed,
  `config.set fast` takes Hermes's words (`fast`/`normal` from Hermex's picker, or
  `on`/`off`, `toggle`, `status`) and sets the chat's routing preset on the relay that carries its
  provider: **Fastest · standard price** by default, or **Fastest · any price** with
  `fastPreset: fastest`. Off clears only a Fast preset, so Priority or Flex chosen on
  the desktop stays. A new chat applies it before its first prompt. `session.info`
  carries `fast` and `service_tier` when the relay can say. Without the plugin, or on a provider it does
  not route, Fast is still refused, and the message now says what to install.
- **Discover always offers dsh-openrouter-plus.** It installs from its repository when
  no configured index lists it; an index entry of that name wins.

### Fixed

- **The plugin starts when installed from npm.** 0.4.0's patch mounted it as
  `@gnanesh/dsh-hermes-facade`, but the package is `dsh-hermes-facade`, so DSH failed to
  import it and neither listener opened. The row now uses the package name.
- **Redde's Agent's Screen no longer asks for Hermes 0.22 (Hermes listener).** It asks
  `display.status`, and the facade answered -32601, which Redde reads as an older Hermes.
  DSH has no bot desktop to watch, so `display.status` now answers that there is no
  screen on this host (`supported: false`, not running, the agent holds the lease).
  The other `display.*` methods still answer -32601.
- **The Hermes mobile app connects (Hermes listener).** Nous Research's own app requires
  fields Hermex and Redde treat as optional, and failed on each reply that left one out.
  It dropped the socket at once ("Hermes did not answer in time"), then could not read the
  bots ("Agents unavailable") or a chat's history. The facade now answers as Hermes does:
  - `client.capabilities` lists `server_requests` (`approval`, `clarify`) with Hermes's flags;
  - `profiles.list` rows carry `path` (a bot's folder) and the rest of a profile row;
    `GET /api/profiles` returns rows instead of names;
  - transcript rows carry every field Hermes sends, null when DSH has no value; session
    rows add Hermes's nullable fields (counts DSH does not report stay out rather than
    read as 0); a newest page says `has_more`, and names the profile it was asked for;
  - `session.control.read` adds `revision` and `updated_at`;
  - `delegation.status`, `process.list`, `rollback.list` and `gateway.capabilities` answer
    empty instead of "method not found".
- **`GET /api/sessions?profile=` lists that profile's chats.** It ignored the parameter, so a
  bot's list showed the main profile's chats.
- **A bot's chat starts in the bot's own folder (Hermes listener).** Redde and Hermex
  name no folder when they open a bot, so its chat used to start in DSH's last
  workspace, which is whatever repository was open last. Such a chat now starts in
  `~/.hermes-bots/<bot>`, made on first use (0700). A folder the app does name is
  still used, and ordinary chats are unchanged. DSH cannot move an existing chat, so
  an old bot chat keeps its folder until Start Fresh.

## [0.4.0] - 2026-12-16

Includes a catch-up with Hermex 2.2–2.5 on the Hermes listener (`:9121`), checked against
the v2.5.0 client sources.

### Added

- **Discover, install and remove plugins (Hermes listener).** Hermex's Discover tab
  lists the plugins of the indexes configured in DSH, leaving out those this DSH
  cannot run. `plugins.manage` `install` takes one of them, a GitHub repository or a
  scoped npm package; `remove` uninstalls what the user installed. DSH undoes a
  catalog install that delivers another package or version, and install scripts can
  only be allowed in DSH.
- **`eventScope`.** A Hermes client now receives the events of the chats it has used
  on its connection instead of every chat on the host. Cards still reach every
  client. `eventScope: all` restores the old behaviour.
- **`interactionTimeoutMs`.** How long an unanswered approval or question waits for
  the phone before the DSH web UI gets it. The default stays ten minutes; `0` keeps
  the card until it is answered or its turn ends.
- **The chat's real permission mode, shown and switchable (Hermes listener).**
  Every `session.info` reports the DSH permission preset the chat runs under,
  where it used to say YOLO off even in Full access. `config.set` `yolo` and
  `approvals.mode` switch it through DSH's `/permission` command and answer only
  once the host confirms: Manual is `workspace-write`, Smart is Auto review, Off
  and YOLO are Full access. A switch covers the current chat only and never the
  DSH default, although Hermex lists the modes under "All chats in this
  Profile". Smart is refused when Auto review is not enabled. A mode picked
  before the first message is applied before that message is sent, or the
  message is refused. A preset that cannot be read shows as `unknown`, one
  Hermex has no mode for as `custom`.
- **Bots on the Hermes listener (Redde and Hermex).** `profiles.create`,
  `profiles.list` (every bot, with its Bot Chat as `canonical_session`),
  `profiles.describe`, `profiles.configure` (soul, description, model,
  revision-checked `ui_meta`; tools, skills and MCP servers report
  `applied:false`), `profiles.get_asset`/`set_asset` (avatar), `DELETE
  /api/profiles/{name}` and `/api/profiles/{bot}/soul`. Bots live in
  `bots.json` in the facade state directory. A bot's chat is a DSH session
  created with `profile`: listed only under its bot (`session.list` now honours
  `profile`, `title`, `include_hidden` and answers a lookup with `resolved_id`),
  started on the bot's model, and given the bot's soul through one DSH
  system-prompt section (`hermes-facade/bot-soul`) that answers per session and
  contributes nothing to any other chat. `session.archive` (Redde's Start
  Fresh) is served. Bot chats are kept out of the main profile's lists and
  project lanes.
- **An open chat shows a turn another client starts (Hermex #1881).** A
  prompt sent from the DSH web UI, the CLI or another phone on the same
  session now streams into a Hermex chat that has it open: `message.start`
  with a `turn_id` once DSH appends the prompt, the reply, then
  `message.complete` and `session.info {running:false}` when DSH ends the
  turn. A resumed or created chat's session is followed through DSH's
  `session/follow` (`src/hermes/foreign.mjs`, at most 4 recent chats per
  socket); the phone's own turns are never shown twice, a chat opened
  mid-turn adopts the running turn, Stop cancels it in DSH, and a prompt sent
  during it waits for it.
- **Stop a running Task (Hermex #1872).** Task rows carry `live_execution`,
  and `POST /api/cron/jobs/{id}/cancel` cancels the running run's DSH session
  turn while keeping the schedule; the row then shows `last_status:
  "cancelled"` with DSH's cause. A Task that runs in a shared chat session is
  refused (cancelling would stop that chat's own turn). `catch_up: false`
  is refused with a reason: DSH always runs the latest missed occurrence once
  after downtime, which is what `true` means.
- **Settings -> Default Model shows the current pick.** `profiles.describe`
  carries `model.default` / `model.provider` from DSH's catalog default.

- **Tasks, Skills and project lanes refresh on their own (Hermex #1885).** The
  gateway broadcasts `cron.changed`, `skills.changed` and `projects.changed`
  in the process-wide shape `HermesChangeFeed` matches on `params.type`
  (no session id, `seq` 0, empty payload). They are driven by DSH's own
  signals, so a change made in the DSH UI or by an agent reaches the phone
  too: `schedule/changed` (create, edit, pause/resume, delete, a run starting
  or reaching idle), `skills/change` (the skill registry's invalidation) and a
  `workspace/follow` stream (a lane added, removed, renamed, reordered or
  refiled; pin/archive moves are not lane changes and announce nothing). The
  stream reopens with a capped backoff and announces once after a gap. Bursts
  coalesce to at most one frame per type every 250 ms, the 5 s workspace cache
  is dropped on every change so `projects.tree` never answers stale lanes, and
  the DSH listeners are attached only while the gateway runs.
- **"Compacting context" (Hermex #1761).** DSH's `compaction/start` and
  `compaction/end` are forwarded and turned into `status.update`
  `compacting` / `compacted`, so a long chat that compacts mid-turn no longer
  looks stalled. A compaction that ends with DSH's error chain also shows a
  standing `notification.show` warning (`key:"compaction.failed"`, with the
  full chain as `detail`), which the next successful compaction withdraws with
  `notification.clear`.
- **`/compress` and `/compact` on a Hermes chat (`session.compress`).** They
  run DSH's own manual compaction (the `/compact` command of
  `dsh-command-compact`, through the host's command execution as `/goal`
  is). "Compacting context" shows while DSH condenses, the reply carries
  the condensed item count and tokens, and the transcript reloads. DSH's busy
  refusal (a turn or another compaction running) is passed through, a focus
  topic is refused because DSH's `/compact` takes none, and an unpromoted
  draft answers "No compactable history yet."
- **`setup.status` (Hermex #1893).** It answers `provider_configured` from
  DSH's model catalog: `true` when a provider route is routable, `false` when
  none is and no provider failed to list (a DSH provider lists no models until
  its credential resolves), and omits the field when it cannot tell, so a new
  host shows "No model provider yet" only when that is true. A Profile other
  than `default` is `4001`.
- **Create Pull Request from the Git menu (Hermex #1873).** `ship-info` now
  answers `{ghReady, pr}`: `ghReady` only when `gh` is installed and signed in
  for the remote's host, `pr` from `gh pr view`. `POST
  /api/git/review/create-pr` takes `{path}` (the client sends nothing else),
  pushes the branch with the existing push-target rules, then runs
  `gh pr create --fill`, and answers `{ok, url}`. `gh-auth` reports
  `{available, authenticated, host}`. It is refused with `409` during a turn,
  on the default branch and on a detached HEAD; a `gh` failure is a `400` whose
  text has tokens, URL credentials and host paths redacted. `gh` runs through
  `execFile` under the git fence, with timeouts, prompts off and `GH_REPO` /
  `GH_HOST` / editor / browser / debug variables removed.

### Fixed

- **An approval resolved elsewhere no longer holds the chat (`:9121`).** The gateway
  waited for the phone's answer inside the loop that reads the turn, so a card that
  was cancelled or answered in another client kept the chat on "waiting", with new
  prompts queued, until the ten-minute timer. The card now leaves with the ask and
  the turn carries on. A card also comes back when the host refused its answer, and
  stays open when one client fails to show it.
- **A new chat reopened from the list while it runs (`:9121`).** Such a chat runs
  under its draft id but reopens under its DSH id, which lost its open card and live
  reply, made Stop do nothing and let a second prompt open a second stream. Both ids
  now reach the same turn.
- **Redde can chat on the Hermes listener (`:9121`).** Redde's "Hermes
  Dashboard" connection speaks the same contract as Hermex 2.x, with three
  differences that broke it. Hermex's own path is unchanged:
  - **WebSocket ticket in the query.** Redde opens `/api/ws?ticket=…` with no
    subprotocol, as stock `hermes serve` accepts it. The facade only read the
    ticket from `Sec-WebSocket-Protocol`, refused the upgrade with 401, and iOS
    showed "There was a bad response from the server" on every chat. The
    subprotocol ticket still wins when both are sent; the query is the
    fallback. A ticket is single-use and lives 30 s, so one left in a proxy
    log is already spent.
  - **Transcript in `session.resume`.** Redde renders a chat from the resume's
    own rows (`omit_messages: false`), and the reply was always empty. An
    explicit `false` now carries the same newest-500 rows
    `GET /api/sessions/{id}/messages` serves. Hermex sends `true` and still
    gets `messages_omitted`.
  - **`GET /api/profiles/sessions`** (All Profiles, archived chats) answered
    404. It now serves the session list for `all` and `default`, and is empty
    for any other profile.
  - **Projects.** `projects.project_sessions` (opening a project) answered
    -32601. It now returns the workspace with its sessions in one `main` lane.
  - **Make default (Redde's model picker, Hermex's Settings → Default
    Model).** `profiles.configure` with a model writes DSH's
    deployment default (the `agent-default-model` entry, through
    `settings/update` with its revision), carrying the reasoning effort over.
    Personality, description, toolsets and bot settings report
    `applied: false`; any profile but `default` is refused (4001).
  - **Slash commands (Redde and Hermex).** `slash.exec` answered -32601, so
    a typed `/command` failed in both apps (Hermex showed "method not found").
    It now runs the line through the host's command execution, the same path
    as `command.dispatch` (`/goal` keeps its translation). `complete.slash`
    serves the `/` completion from the command catalogue, which Hermex now
    shows too.
  - **`clarify.respond`** (a question answered from a notification or after a
    reconnect) resolves the open request like `clarify.lock`.
  - **MCP servers (Redde's Settings → Agent → Gateway), built-in only.**
    `GET /api/mcp/servers` lists DSH's built-in MCP manager
    (`@deepseek-ai/dsh-mcp-manager`): names and live status from its `watch`
    stream, transport and URL/command from its settings entry (no env or
    headers). `PUT …/{name}/enabled` sets that one path through
    `settings/mutate`, revision-checked; a plugin-registered server is refused
    (409). `POST …/{name}/test` runs the manager's probe. Servers owned by a
    separate MCP plugin are not listed.
  - **Tasks blueprints and toolsets.** `GET /api/cron/blueprints` and
    `GET /api/tools/toolsets` answer empty lists instead of 404; their writes
    are refused with a reason.
- **The 24-hour Usage window (Hermex #1690) stays inside it.** `days=1`
  no longer puts a session on a day row before the window, and token rows use
  the host's local days, as the cost rows do. The cost meter keeps whole
  days, so a `days=1` cost still covers yesterday and today.
- **Create PR never pushes onto the default branch.** A topic branch made with
  `git switch -c topic origin/main` tracks `main`; create-pr now pushes
  `<branch>:<branch>` (with `-u` when the upstream differs) and passes
  `--head` to `gh pr create`.
- **`/goal` on a chat's first session.** The phone keeps a chat's draft id
  after its first prompt; `command.dispatch` and `session.control.read`
  passed it to DSH, which answered "session not found". They now resolve the
  promoted id, as the other methods do.
- **The model picker was empty on DSH 0.3.** DSH 0.3 moved the model catalog
  from `session/modelCatalog` to the settings controller's `models/catalog`
  (same shape), so `model.options`, `/api/models` and `setup.status` saw no
  providers. The catalog is now read from `models/catalog`, with
  `session/modelCatalog` kept as the fallback for a 0.2 host.

### Not done, on purpose

- No `model_switch.dropped`, credits or `/login` notices: DSH has no such
  signal (`config.set model` applies at once and is never deferred).
- Folder and website approval cards (Hermex #1911) stay as command cards: a
  DSH approval request names no path or host.

## [0.3.0] - 2026-11-18

### Added

- **The Plugins screen for Hermex 2.1.0, at package level.** The Hermes
  listener now answers `plugins.manage` over DSH's plugin bundles, so
  Settings -> Server -> Plugins lists the plugin packages the profile composes
  the desktop screen lists (on this deployment 41 where the Loader's internal
  composition entries gave 264) for the one Profile, `default`: a row's key is the
  package name, its name the package's display title (else the package name),
  its version the package version, its description the package manifest's (one
  line), and its source `user` when the profile installed it, `bundled` when
  the installation supplies it. `toggle` applies
  `pluginManager/setBundleEnabled` instead of flipping a Loader entry; `update`
  now works for registry packages, where DSH lists the newer versions, installs
  the newest that is still a valid bundle and compatible with this DSH, and
  answers the toggle's reply shape (nothing newer answers `ok` with
  `unchanged`). `restart_required` is set when the host defers the change to
  the next start, `gateway_reloaded` is always false, and the row is read back
  after a change (`plugin:null` when that read fails, so the client re-reads).
  A read-only package, a failed, cancelled or `overridden` change, a git-pinned
  package (it updates to a commit on the host, not from the phone) and one with
  no update path are `5026` refusals, the DSH-worded ones carrying DeepSeek
  Harness's own text. `settings` is still refused `5026` (DSH packages declare
  no settings form), `install`/`remove` are still refused `5026` (the
  `dsh plugin` command / pnpm is the only path), an unknown package is `4020`,
  an unknown Profile `4064`, malformed params `4021`, Discover's plugin catalog
  stays 404 (that catalogue is Nous's Hermes marketplace, not DSH's npm
  packages), and a host with no pluginManager service answers `-32601`, which
  Hermex 2.1.0 renders as its "Couldn't Load Plugins" screen rather than a
  broken list.
- **Transcript images and Quick Look now work on `:9121`.** Hermex resolves a
  Markdown image's absolute path through `GET /api/media`, and Quick Look uses
  `GET /api/file/raw`; the Hermes listener did not proxy either route, so an
  image could render nowhere after the app asked the second port. Both now use
  the same fenced download path as the in-chat Files browser, so the phone
  needs neither the DSH web endpoint nor a Tailscale URL.
- **Cold-open tool rows.** A fresh Hermex launch (cursor 0) cannot replay the
  active turn, so it rebuilds from `GET /api/sessions/{id}/messages`. While a
  turn is active, the messages page now also appends tool rows that exist only
  in the event ring (deduped by `tool_call_id`), so the current step's tool/code
  cards render before the assistant message settles. Warm reattach remains
  event-replay based; settled transcripts are unchanged.
- **Persisted tool cards survive a reopen.** The facade folds a tool result
  into its top-level `tool_calls` array and deliberately emits no
  `role:"tool"` rows. The gateway's messages page now re-materializes one
  tool row per call after its assistant row (with `tool_call_id`, `tool_name`,
  result snippet and `is_error`), so Hermex's canonical transcript projection
  rebuilds the tool/code cards on a reopened chat instead of showing only the
  reasoning rows the live turn had already shown.
- **Goal polish.** `/goal` is now listed in `commands.catalog` with its
  argument hint, and a successful goal command publishes one
  `session.control.update` carrying the same snapshot `session.control.read`
  returns. A clear publishes `{control:{}}`; loop/heartbeat keys remain absent;
  `done`/`stop` still map to clear.
- **Active-turn replay pin.** Reattach hardening: while a turn is in flight its
  first event is pinned as a replay floor (bounded at 20,000 events), so a
  Hermex cursor inside the turn replays contiguously and keeps the tool/code/
  reasoning rows instead of falling back to a transcript that lacks them. After
  settle the ring trims back to the quiet 5,000; a cursor before the turn start
  or a cold open still reports `truncated`.
- **Long-turn replay on reattach.** The gateway's per-session event ring went
  from 1000 to 5000 events. A Hermex client that returns to a running turn
  calls `session.events.since`; at 1000 the ring was truncated after about an
  hour, so the client fell back to the persisted transcript (which lacks the
  in-flight tool rows) and showed only the live status. 5000 covers the
  reported ~1300-event turn; a turn longer than that can still truncate.
- **Live Working `starting` edge.** `session.active_list` reports `starting`
  between an accepted `prompt.submit` and the turn going live, so a concurrent
  list read shows Working instead of nothing. The marker is cleared on the
  active transition, a refusal/failure, and settle; a rejected submit never
  leaves one behind.
- **Memory `overwrite:false`.** A save against an existing
  `$DSH_HOME/AGENTS.md` now answers `409` and leaves the old text intact; a
  missing file is still created, and absent/true keeps replace semantics.
- **Full Git push-target parity.** Push prefers `branch.<name>.pushRemote`,
  then `remote.pushDefault`, then the upstream remote, with an explicit
  `<branch>:<upstream-branch>` refspec. A remote name containing `/` and a
  `push.default=matching` config cannot redirect the push; a leading-`-`
  remote is refused.
- **Goal surface (partial).** `command.dispatch` runs the host's own `/goal`,
  translating the webui vocabulary (`status`/`show` -> status, `done`/`stop`
  -> clear, other text an objective) and refusing DSH-only
  `wait`/`gate`/`draft`/`unwait` rather than creating goals named after them.
  `session.control.read` returns the goal snapshot (status/turns) from DSH's
  projection; loop and heartbeat are absent, so their controls never render and
  `session.control` stays unavailable.
- **Durable upstream-gap catalogue.** `docs/08-upstream-gaps.md` records every
  surface the phone expects but DSH cannot honestly provide (session preview,
  chat cost on the Hermes path, loop/heartbeat, bots, side tasks, transcript
  rewind, TTS, etc.), with evidence, the current refusal, and the smallest
  upstream change. It distinguishes UPSTREAM from CLIENT/FACADE/LIMIT/NON-GOAL.
- **Live Working / Needs-you on the Hermes listener.** `session.active_list`
  answers `{sessions:[{session_key,status}]}`: a running turn is `streaming`
  (Working), an open approval/clarify is `waiting` (Input / Needs you), and
  idle sessions are omitted. `sessions.changed` is broadcast on turn and
  request boundaries so the list refreshes without a poll; it carries no
  session id and is not replayed, because a reattaching screen re-reads the
  list. A promoted draft is listed under both its draft id and its stored DSH
  session id so the row and the open chat resolve the same state.
- **Memory saves on the Hermes listener.** `POST /api/files/upload` now writes
  the managed `.../memories/MEMORY.md` path through to
  `$DSH_HOME/AGENTS.md`: base64 `text/plain`, empty content clears, 2 MiB cap,
  valid UTF-8, and an atomic 0600 temp + rename. USER.md and every other path
  keep their 404; the requested path is never opened, so no arbitrary write is
  exposed. The screen's read-back resolves the new text.
- **Host dictation on the Hermes listener.** `POST /api/audio/transcribe`
  now uses DSH's real `speech/transcribe` instead of 404ing. Hermex records
  `audio/m4a`, so compressed audio is converted to canonical 16 kHz mono PCM16
  WAV with `/usr/bin/afconvert` on macOS or `ffmpeg` when installed, then sent
  to the Remote; WAV passes through. A host with no converter answers 400 with
  a detail (never a fabricated transcript); provider refusals are 400, an
  unknown profile 404, an unexpected failure 500. Bounds are 25 MiB recording
  / 36 MiB body; the stock speech Remote's 4 MiB/120 s default still applies.
- **Git polish.** Push now derives its target from
  `branch.<name>.remote`/`merge`, so a remote name containing `/`
  (`team/origin`) is no longer misread from `@{u}`; the explicit
  `branch:upstream` refspec still ignores `push.default=matching`. Status and
  review reads pass `--untracked-files=all`, so an untracked directory lists
  its files (still capped at 500 and hidden-filtered) and the one-file stage
  guard can stage one.
- **The in-chat Files browser on the Hermes listener (read-only).** Hermex
  offers a workspace browser for a chat whose `session.info` names a local
  terminal backend, so `session.info` (drafts, resume snapshots and live
  events) now reports `terminal_backend:"local"` along with the existing
  `cwd`. The listener serves the three read routes the phone calls:
  `GET /api/fs/list` (folder entries with `isDirectory`),
  `GET /api/fs/read-text` (text with a 512 KiB preview and a `truncated`
  flag, or `binary:true` with the size) and `GET /api/fs/download` (the bytes
  and content type; a relative MEDIA path resolves against `session_id`'s
  folder, and `attachment:` refs answer 400). They translate the facade's Legacy
  file reads, so the two transports keep one mapping. Sizes match the host: a
  preview reads only the first 512 KiB through the facade's new `max_bytes`, and
  a source over 64 MiB answers `413 File too large` before it is buffered; a
  directory answers `400 Path points to a directory` on both routes.
- **The in-chat Git menu on the Hermes listener (read-only).**
  `GET /api/fs/git-root` resolves the repository holding a chat's folder, and
  the listener serves the panel's reads: `/api/git/status` (branch,
  ahead/behind, staged/unstaged/untracked/conflicted counts and rows),
  `/api/git/review/list` (uncommitted/branch/lastTurn), `/api/git/review/diff`,
  `/api/git/file-diff`, `/api/git/review/rev-parse` and `/api/git/branches`.
  `git` runs through `execFile` (no shell) with a timeout, a bounded buffer and
  optional locks off, and with `GIT_DIR`-style variables removed; the read-only
  Git scope admits the repository root above a chat folder (the client names
  that root on every read) and nothing else. A credential file is filtered from
  the rows and its diff answers 403. `base`/`ref` are validated as revisions so a
  query cannot inject a git option, a `file` is realpath-checked inside the root,
  a symlink is refused, and a deny-root (the state dir, `$DSH_HOME`, `~/.ssh`, …)
  or `.ssh`/`.aws`/`.gnupg`/`.dsh` component is hidden and refused. The all-add
  fallback runs only for a genuinely untracked file, so an unchanged tracked file
  is never served whole; a deleted (uncommitted) row still diffs. This change
  kept the panel read-only; the Git-writes entry below supersedes that sentence.
  `ship-info` still answers no pull request. Tests use a temporary repository and
  cover the ref-injection, symlink-escape and deny-tree attacks plus a deleted file.
- **Session search on both listeners.** `GET /api/sessions/search` now backs the
  session list's search field on `:9120` and `:9121`. One facade reply carries
  the Hermes host's `results` (session row, `match_type`, `lineage_root`) and the
  webui's `sessions` rows (with `match_preview`), so both clients read the same
  search. A host content row carries no excerpt: DSH's search exposes no role,
  and Hermex keeps a snippet only when it knows who wrote it. Matching runs id first, then DSH's literal
  message-content search (`session/search` — it never resumes an agent), then a
  title supplement; an empty query answers an empty result, the limit is capped
  at 100 (DSH returns at most 20 content hits, filled by the id/title lanes), and
  a source filter DSH cannot satisfy (`sources=cron` — DSH stores no session
  provenance) honestly matches nothing. Tests cover both shapes, all
  three lanes, the empty query, the limit, the source filters and `/stats`
  staying 404.
- **Chat telemetry on the Hermes listener (context + tokens, no cost).** A turn
  now fills the context ring. `host.sessionUsage` reads DSH's `tokenUsage` and
  `contextPressure` projections through `session/projections`; the facade
  publishes a live `usage` frame with the assistant message and the
  authoritative `usage` on its `done` event, and the gateway maps both to the
  host vocabulary: `session.usage` mid-turn and `usage` on `message.complete`,
  each `{input, output, context_used, context_max}`. The Legacy SSE
  `done.usage` is the context-window snapshot (`input_tokens`,
  `output_tokens`, `context_length`, `last_prompt_tokens`), so both transports
  fill the same ring. **No cost**: DSH reports tokens, not prices, and the app's
  Hermes chat snapshot ignores cost even when present — Usage/Insights stays
  token-only. `partial`/`persisted_turn` remain absent (the saved row ids are
  not in the turn event). The facade's `/api/session` detail and JSON export
  carry the same snapshot, so the Legacy ring survives the app's post-turn
  transcript refresh.
- **Tasks/cron on the Hermes listener (local delivery only).** The Tasks screen
  now reads and writes DSH schedules: `GET /api/cron/jobs` maps a schedule entry
  to a job (name, prompt, schedule text, next/last run, state),
  `GET /api/cron/jobs/{id}/runs` maps a delivery to a run whose `id` is the
  session it ran in, and create/edit/pause/resume/trigger/delete translate to
  `schedule/create|edit|run`. The editor's schedule text is parsed into a DSH
  timing DSH's validators accept (five-field numeric cron, `every` ≥60 s,
  `daily`/`weekdays`/`weekly` at HH:MM stored as HH:mm:ss with ISO weekdays, an
  ISO time with an offset, or DTSTART+RRULE); invalid text or a host
  `schedule/input-invalid` answers 400. Delivery
  is local only: a non-local `deliver`, model, provider or skills are refused
  with a reason instead of being silently ignored, and a trigger the service
  reports as already pending answers `409`. Run history is the schedule's
  delivery records, so a run opens as its session; there are no host output files
  or per-run cost. `sources=cron` on the agenda stays empty because DSH stores
  no session provenance. Tests cover the mapping and the full lifecycle through
  the gateway and the facade.
- **Memory (now read/write).** The Memory screen now loads on the Hermes listener: `profiles.list`
  carries the real, absolute `$DSH_HOME` path, `GET /api/config` turns on only the memory
  section, `GET /api/profiles/default/soul` is an empty soul, and
  `GET /api/files/read` serves `.../memories/MEMORY.md` as the global
  `$DSH_HOME/AGENTS.md` (a missing file answers 404, so a fresh host is an honest
  empty state). There is no USER.md (the section is off; DSH has no user-profile
  file) and no soul; saves use `POST /api/files/upload` (see the newer Memory entry above). `/api/files/read`
  serves only that allowlisted suffix — every other path is 404 — so Memory is not
  a second file browser and does not bypass the Files fence for arbitrary paths.
  Per-workspace `AGENTS.md` files are not part of this global screen. Tests cover
  the loaded document, the empty state, the 404s and both refused writes.
- **Skills (read-only).** The Skills screen now lists DSH's catalogue:
  `GET /api/skills` maps `skills/list` to the bare array the app decodes, and
  `GET /api/skills/content` returns the named skill's SKILL.md plus its catalog
  path (an unknown name is 404). DSH's catalogue is per session composition, so
  the newest chat supplies the cwd/preset; no sessions means an empty list.
  `PUT /api/skills/toggle` answers 400 with the reason: DSH has no
  skill-disable primitive. Linked files are the app's `/api/fs/*` reads from
  the SKILL.md folder and appear only when that folder is inside a chat's fenced
  roots. The Skills route is also served on the Legacy listener. Tests cover the
  list, the content, the 404 and the refused toggle.
- **Usage/Insights (tokens + cost).** The Usage screen reads
  `/api/analytics/usage` and `/api/analytics/models` from DSH's cached session
  projections: sessions, input/output/cache-read tokens, per-model rows and a
  UTC daily chart, for the requested 1-365 day window. A session's cumulative
  tokens land on its last prompt day (falling back to the row's updatedAt),
  archived and subagent sessions are included, and its last-used model names
  its row (a session with no model counts in totals/daily but adds no model
  row). When `dsh-cost-meter` is installed, `costMeter.getBillingStatistics`
  supplies total, daily and per-model cost over the retained ledger (USD; the
  plugin's display currency does not change it); without it the report stays
  token-only. `insights.get` answers `{messages:0}` because DSH exposes no
  message count; the screen marks that total approximate. A window with no
  sessions is a real empty state. Tests cover the host aggregation, the
  subagent/window attribution, the cost merge (including cost-only rows) and
  the routes/RPC.
- **Git writes on the Hermes listener.** The in-chat Git menu can now stage,
  unstage and revert one file (unstage also all), commit the staged index,
  push the current branch (upstream, or `origin` as its new upstream), and
  switch branches. The app's `:(literal)` file prefix is normalized before the
  shared path fence validates it; a symlink or credential path is still refused.
  Every write answers `409` while a turn on this listener is running, a conflict is `409`,
  an empty index is `409` for commit, and a bad ref/path or git failure is `400`.
  `commit-context` now returns the staged diff and recent subjects for the app's
  message helper, and status carries the `totals` block the client reads.
  Push needs non-interactive credentials and an origin; hooks run under a 60 s
  timeout. Tests cover a real temp repo: stage/unstage (including the literal
  prefix), revert (tracked/new), commit, push with a bare remote, branch switch,
  commit context, and the route's idle guard.
- **Package-provided skills open instead of 404ing.** DSH's `skills/list`
  omits `path` for skills a plugin or bundle contributes (`dsh-badge`,
  `dsh-interconnect`, `visualize` on this host), so selecting one asked for
  content with no file to read and the facade answered 404. The host now
  indexes the package `assets/*.md` from every profile and the global DSH
  install, so those three skills show their real body; a pathless skill with
  no asset falls back to its catalogue description instead of an error.
  Unknown names still 404. Tests cover the asset lookup and the description
  fallback.
- **Long tool-heavy turns no longer look like an empty chat.** Hermex's first
  history read takes one newest page and, with no rows held, treats that page as
  the start. A page of assistant rows carrying only reasoning/tool calls has no
  text anchor, so its projection rendered nothing and the chat cleared after the
  cached transcript (a 774-message session with 482 tool calls was hitting this).
  The gateway's `GET /api/sessions/{id}/messages` now widens the **newest** page
  backwards to the closest row with text when the requested window is
  tool/reasoning-only; the widened page is at least `limit` rows and may be as
  wide as the history window when the anchor is farther back, so older-history
  pagination still starts after the returned rows. Older pages are unchanged.
  Tests cover the widened window and the untouched offset page.
- **Chat attachments (images and documents).** The Hermes listener now stages
  what the phone attaches. `POST /api/chat/image-upload` validates a base64
  PNG/JPEG/WebP/GIF (≤20 MiB) under its own 32 MiB route cap, derives the leaf
  extension from the declared MIME (a JPEG named `photo.png` is stored `.jpg`),
  writes it under the facade uploads root (default `~/.hermes-uploads`) and
  returns the absolute path the app appends in its vision-reference block.
  `prompt.submit` realpath-checks that path inside the uploads root, keeps the
  app's two-line reference in the user text (Hermex rebuilds the attachment chip
  after a reload), and sends the staged file's bytes as a native
  `session/prompt` image part; only the path travels to `/api/chat/start`, so a
  multi-megabyte image no longer hits the 2 MiB start body. A queued prompt
  keeps its images. `file.attach` stages one document (≤25 MiB; the socket
  frame cap was raised to 48 MiB) and answers `{attached, path, ref_text}`, with
  the path quoted when it contains whitespace. Both previews read the same path
  through `/api/fs/download`, whose fence admits the uploads root. Filenames are
  sanitized and generated; the state dir and `$DSH_HOME` stay fenced off.
  Documents remain path-based (DSH's native file part needs a
  `fileUploads/upload` receipt the adapter does not broker), and the uploads
  root is append-only. Tests cover both upload routes, the MIME/extension fix,
  3 MiB of image bytes, a 6 MiB document, the native image part, the preserved
  history row, multiple/no-image prompts, the symlink refusal, the facade's
  internal-only path gate and the preview read.
- **A shared path fence for file surfaces** (`src/hermes/fence.mjs`). Hermex
  sends absolute host paths and its own check is explicitly not a security
  boundary, so a path is served only when its realpath is inside a chat folder
  (a DSH workspace, a known session folder, or the folder a draft picked).
  The facade state directory, `$DSH_HOME`, `~/.ssh`, `~/.aws` and
  `~/.gnupg` are never served, even from inside an allowed root; a symlink is
  resolved first, so it cannot point out. It also mirrors the host's own Files
  guard: `.env`/`.env.*`/`.envrc`, `.git-credentials`, `auth.json`,
  `credentials`, `config.yaml` and the other credential basenames are refused
  wherever they sit, any `mcp-tokens`/`pairing`/`.ssh`/`.aws`/`.gnupg`/`.dsh`
  component is refused, and the same names plus the host's build/VCS caches are
  hidden from listings. A denied
  path answers `403 {"detail":"Path is outside the session workspace"}`; a
  credential answers `403 {"detail":"Access to sensitive files is not allowed"}`.
  The host's secret-cache basenames (`bws_cache.json`, `bws_cache.enc.json`,
  `op_cache.json`, `photon-sidecar.json`) are included in that guard. Git
  reuses this fence; Memory will too. The Legacy `:9120` file routes are
  unchanged.

- **Hermes-protocol listener (port 9121).** Hermex 2.0 talks to a Hermes host
  (REST + JSON-RPC over a WebSocket) by default and files webui servers as
  Legacy. The plugin can now serve both contracts side by side, so the same app
  can be pointed at either kind: :9120 keeps the webui surface unchanged, and
  :9121 answers the Hermes host contract. The new listener is a translation
  layer, not a second integration: it calls the webui facade over loopback with
  an internal token, so sessions, transcripts, streaming, approvals,
  clarifications and export keep exactly one implementation. Config:
  `gatewayEnabled` (default true), `gatewayPort` (9121), `gatewayBindHost`,
  `gatewayLanHost` (`auto` also binds the Wi-Fi LAN and Tailscale IPv4 over
  plain HTTP, like `lanHost` does for the webui listener).
  Full contract, method table, event vocabulary and gaps:
  [docs/06-hermes-gateway.md](docs/06-hermes-gateway.md).
- **A dependency-free RFC 6455 server** (`src/hermes/ws.mjs`). The Hermex client
  presents its ticket in `Sec-WebSocket-Protocol`
  (`hermes-gateway-v1, hermes-gateway-ticket.<ticket>`) and expects the protocol
  name echoed, so a generic WebSocket library is not enough. The module handles
  the opening handshake, masked client frames, fragmentation, ping/pong and the
  close handshake, and is tested against Node's own `WebSocket`.
- **Hermes boot and auth**: `GET /api/status` (version 0.22.5, stable
  `install_id`, `auth_required:true`, `auth_providers:["basic"]`),
  `POST /auth/password-login` against the same scrypt record as the webui
  listener, `hermes_session_at`/`_rt`/`_provider` cookies,
  `GET /api/auth/me`, `POST /api/auth/ws-ticket` (30 s, single use), and the
  `gateway.ready` frame with `replay_epoch` and `session_authority:false`.
- **The chat path on the socket**: `prompt.submit`, `session.create`,
  `session.resume`, `session.list`, `session.title`, `session.branch`,
  `session.interrupt`, `session.steer`, `session.events.since`,
  `model.options`, `commands.catalog`, `config.set` and `client.capabilities`.
  Unimplemented methods answer `-32601`, which the client records and uses to
  hide the control, exactly as it does on an older host.
- **Hermes events with per-session sequence numbers**: message.start / delta /
  interim / complete, reasoning.delta, tool.start / complete, session.title,
  session.info, request.cancel; a per-session ring answers
  `session.events.since` with contiguous `seq`, so a reconnect does not force a
  transcript rebuild.
- **Approvals and clarifications as server-to-client JSON-RPC requests**, the
  2.0 contract's own human-in-the-loop shape (no polling, no side streams). The
  answer is accepted either as `approval.respond` / `request.answer` /
  `clarify.lock` or as a result frame; a turn that ends withdraws whatever is
  still open.
- **The REST session surface** the Hermes chat screen reads:
  `GET /api/sessions` (order/archived/limit/offset), `GET /api/sessions/{id}`,
  `GET /api/sessions/{id}/messages` (500-row pages, latest-first),
  `PATCH /api/sessions/{id}` (title/pinned/archived),
  `GET /api/sessions/{id}/export`, plus `/api/profiles/active`, `/api/config`,
  `/api/models` and `/api/commands`.
- **An internal loopback credential.** The gateway cannot hold the user's
  plaintext password (only its scrypt hash is stored), so the two listeners share
  a 0600 token at `~/.dsh/hermes-facade/internal.token` that the facade accepts
  only from loopback. The auth boundary is unchanged for the phone.
- **Tests and a probe build.** `test/hermes-ws.test.mjs` covers the socket codec;
  `test/hermes-gateway.test.mjs` drives boot, login, ticket, `gateway.ready`,
  capabilities, session list, REST paging, a streamed turn and an approval
  answered as a reverse request. `scripts/standalone.mjs --gateway-port N` boots
  both listeners against the mock agent for hand probes.

### Changed

- **The compatibility matrix now covers both transports.** `docs/05` is
  restructured into the Legacy webui surface (`:9120`) and a first-class Hermes
  host surface (`:9121`), with the app's behaviour, bridgeability and the known
  defects for each. `docs/07-v2-roadmap.md` is new: parity with the Legacy
  server first, then the V2-only screens, ranked by value per effort with
  acceptance criteria.
- `docs/06` records the write fence, the clarify request shape the client
  decodes, and the remaining chat-wire gaps (usage, `terminal_backend`).

- The webui listener now also accepts the loopback internal token, in addition to
  its cookie. Nothing else about :9120 changed.
- `/api/profile/switch` and `/api/profile/create` still refuse (Profiles are not
  a DSH concept), which also blocks Move to Hermes from reading this server as a
  source; tracked in docs/06 §9 as the next gap.

### Fixed

- **The Hermes listener's session write fence.** Hermex reads
  `GET /api/sessions/{id}/mutation-snapshot` before every rename, pin or
  archive and rethrows anything but a 200 (or the host's "old server" 404
  wording) — so on `:9121` every list action failed even though the PATCH route
  existed. The listener now answers the snapshot with
  `{session_id, exists, runtime_revision}` (`exists:false` for an unknown id),
  seeds the revision from the session's activity timestamp, advances it on every
  write and turn, validates `request_id` + `expected_revision` on a PATCH
  (`409 revision_conflict` / `409 mutation_identity_required`), and applies a
  write with no identity bare for an older client. `unread` is refused with a
  detail instead of a 200 that changed nothing.
- **Hermes-listener wire defects from the compatibility audit.** The turn now
  reports the canonical `message.complete.status:"complete"`; `session.interrupt`
  answers `interrupted`/`not_interrupted`; `session.title` has its read form
  (omit the title); `session.list` returns the same row shape as REST;
  `session.info` falls back to the catalog's default model/provider when the
  session has no selection, so the composer's chip is never blank; a `PATCH`
  applies every field it names,
  not just the first; `/api/sessions/search` and `/stats` answer a plain 404
  instead of the row regex's "Session not found"; `sources` is matched as a CSV
  of names (`cron` no longer empties the list by substring) and `limit=0` is
  honoured; reverse requests go only to sockets that advertised
  `client.capabilities {server_requests:true}`, and a raw JSON-RPC answer now
  withdraws its card; the login rate limit keys on the forwarded client (trusted
  only from loopback) so one phone behind `tailscale serve` cannot lock out the
  rest; an empty prompt is refused before a draft is promoted and a double submit
  queues instead of racing; Fast and yolo are refused with a key-level error
  rather than echoed as applied. The gateway suite covers these.

- **Reverse requests survive a reconnect and a stop.** The withdrawal frame is
  the host's `{id, method, reason}` (it was `{request_id}`, which the client
  ignores, so a timed-out or withdrawn card stayed up); `session.resume` and
  `session.events.since` now carry `open_requests`, so a phone that reattaches
  gets its pending approval or clarification back instead of an empty list that
  clears the card; a request raised while no socket was connected is registered
  and replayed rather than dropped; and `session.interrupt` withdraws the
  session's open requests (reason `interrupted`) and settles the turn, instead of
  leaving the pump parked until the request's TTL.
- **The Hermes listener never inherits a widened `bindHost`.** `gatewayBindHost`
  defaults to loopback; widening is explicit via `gatewayBindHost` or
  `gatewayLanHost` (which inherits `lanHost`, so `lanHost: auto` covers both
  listeners over plain HTTP).
- **The websocket ticket is accepted only from the subprotocol offer**; the
  query-parameter fallback is gone, so a credential never lands in proxy logs
  and the docs' claim about the handshake holds.

### Known gaps

- No session import, kanban or bots on the Hermes listener: each is a separate
  backend (and DSH has no kanban store), so those methods answer `-32601` and the
  app hides the control, as it does on an older host. Workspace
  add/remove/rename/reorder and the session lifecycle actions (delete, duplicate,
  compress, clear, undo, retry, truncate, move) still refuse honestly. Move to
  Hermes cannot use this host as a destination until DSH can accept a
  transcript.

## [0.2.0] - 2026-11-07

### Added

- **Session export.** `GET /api/session/export` now answers (it was a 404; only
  `POST` was stubbed). `format=json` (the default when the param is absent) returns the
  machine-readable dump the app's Move-to-Hermes import reads (`session_id`, `messages`,
  `archived`, timestamps, model and token totals); `format=html` returns a self-contained
  transcript for sharing; `format=markdown` (also `md`) is accepted for human-readable
  copies. The transcript is the same `timelineOf()` mapping `GET /api/session` serves, and
  the response carries the file's `Content-Type` plus
  `Content-Disposition: attachment; filename="hermes-<session_id>.<ext>"`, which is where the
  app reads the share-sheet filename from. An unsupported format is a 400, an unknown session
  a 404.
- **Pinned and archived sessions are visible.** The session list used to report
  `pinned:false, archived:false` for every row and never listed an archived chat, even though
  the pin/archive writes already landed in DSH. `host.workspaces()` now captures the
  registry-global `pinnedSessionIds`/`archivedSessionIds` from the workspace baseline, and each
  list/detail row carries the real flags. The default response still hides archived rows and
  reports the full `archived_count`, so the app's Archived entry appears; `include_archived=1`
  (or `true`/`yes`) appends them, and `archived_limit` caps how many archived rows are sent.
  Pin and archive writes now drop the cached workspace baseline too, so the next list read
  shows the change instead of waiting out the cache.
- **Live model overlay.** `GET /api/models/live` returns the cached catalog in the shape the
  picker's overlay expects — `{provider, models:[{id,label}], count}` — using the same group
  and provider-id spelling as `/api/models`. It echoes the active provider (or the requested
  `provider`) so the app can replace the matching group instead of blanking the picker.
- **Providers list.** `GET /api/providers` now derives its entries from the model catalog's
  provider groups rather than answering an empty stub: `id`, `display_name`, `has_key`, the
  provider's models and `models_total`, plus `active_provider`. A provider the catalog could
  not list appears with the host's message in `auth_error`.
- **Diagnostics.** `~/.dsh/hermes-facade/access.log` records one JSON line per request
  (method, path, query, status, duration, user-agent) with `unknown`/`stub`/`effort`/`error`
  annotations, and `unknown-endpoints.log` records — always, with no flag to turn on — every call
  to an endpoint the facade does not implement, including the request body. `client_gone: true`
  marks a request the client abandoned before the answer, which is what a client-side timeout
  looks like from the server. Both rotate at 1 MiB and never throw.
- `GET /api/list` and `GET /api/file` serve the workspace file browser: a directory listing and a
  text file's content. They were 404s, which the app renders as "the endpoint was not found".
- **Compatibility matrix.** [docs/05-compatibility-matrix.md](docs/05-compatibility-matrix.md)
  records every Hermex 2.0.1 surface, the endpoint behind it, the current state, what the phone
  shows, and whether the gap is bridgeable in this plugin, needs a DSH primitive, or belongs to the
  Hermes gateway transport. README's support table and docs/00's design snapshot now point at it.
- **Transcript paging.** `GET /api/session` now honours `msg_before` and returns a real
  `messages_offset`/`messages_truncated` cursor, and the first page is 200 messages instead of the
  50 the client asks for. A chat can be scrolled back through its whole (bounded) transcript instead
  of stopping at the newest window; `message_count` is the total, not the page length. Config
  `historyWindow` (default 800) and `historyPage` (default 200) tune it.
- `/health` also reports `active_streams`, the `history` page/window sizes and a `features` list.
  The client ignores unknown keys; they let an external check see which build is live and whether a
  turn is streaming.
- **Tool results in reloaded transcripts.** `GET /api/session` now emits the client's
  `tool_calls` list, built from the session's `tool/call` and `tool/result` events: name, a
  bounded result preview, error verdict, duration and the anchored assistant message index. A
  reopened chat draws completed tool cards with their output instead of bare calls. Messages stay
  user/assistant only, so hidden `role:"tool"` rows never consume a page; arguments still ride on
  each assistant message's `tool_calls`, and a compaction-replaced result is priced against the
  event it replaced so its duration stays truthful.
- `/health` also advertises two new build markers, `approval-retract` and `clarify-markers`, so a
  hot-reloaded build can be told apart from one that still loses approval details on reconnect.

### Fixed

- **Subagent sessions are hidden for now.** DSH child-agent sessions (`origin: "subagent"`) are
  runner-owned and only addressable through their durable parent; listing them made Hermex show
  them as ordinary chats, and a plain open returned a 500 ("subagent Sessions require their
  durable parent address"). `GET /api/sessions` now filters them out and a direct open answers 400
  with a readable detail. Hermex's own Settings → Sessions → Subagent Sessions toggle can show
  them only when rows are tagged `session_source: "subagent"` and reads use the parent address;
  that is future work (see docs/05).
- **A failed or cancelled turn no longer looks successful.** The terminal SSE event was always
  `done`, so a provider error, a blocked turn, an output-token cut-off and a cancel all told the
  phone the run completed. `turn/end.reason` is classified now: `completed` keeps `done`,
  `aborted` (user Stop, parent, dispose) sends `cancel`, and every other kind (`error`,
  `blocked`, `max-tokens`, `interrupted`, or a kind a host plugin adds) sends `error` carrying
  the reason's message. `error`/`cancel` are closing frames for the app, so they are not
  followed by `stream_end`, `/api/chat/stream/status` reports the matching `terminal_state`,
  and a replayed journal ends the same way. A `turn/end` with no reason (an older host, or an
  event synthesized without one) still completes, so a host that reports nothing keeps the old
  behaviour. `scripts/standalone.mjs --turn-outcome failed|cancelled` — and the mock host's
  `setTurnOutcome` — emit these turns for a hand probe or an integration test.
- **Finished stream journals are pruned.** `streams.mjs` had a `prune()` no one called, so
  every finished turn's replay journal stayed in memory for the process lifetime. `finish()`
  now stamps `finishedAt` and prunes: finished streams older than the replay window (30 min by
  default, `streamRetainMs` to tune it) go, and at most 64 finished streams are kept for
  reconnect, oldest first. Live streams are never pruned.
- **Approval cards explain themselves after a reconnect.** `GET /api/approval/pending` and the
  `initial`/live SSE payloads used to carry only `approval_id`, so a phone that re-attached (or
  polled) showed a bare card with no command/description. The pending record now keeps both — the
  tool name as `command`, the asker's localized `displayReason.en` (else its `reason`) as
  `description` — and every payload is built from it. The pending approval is also retracted when
  it stops being answerable: answering it, a GUI-side answer, a cancelled turn and the 10-minute
  timeout all send `{"pending":null,"pending_count":0}` on `/api/approval/stream` and on the live
  chat stream, and responding to an id that is already resolved (or timed out) answers
  `409 {"stale":true}`, which the app renders as "that approval request already expired" and
  dismisses the card. An empty/unknown `choice` is refused with `200 {ok:false}` instead of
  silently becoming a grant.
- **Approve for a session, or always.** "Allow session" and "Always allow" were collapsed into a
  single `allowed-once` and forgotten, so the card came straight back. DeepSeek Harness's approval
  contract grants exactly one outcome (`allowed-once`; the other vocabulary is `rejected`,
  `cancelled`, `unavailable`), so the wider scopes are now held by the facade: the current ask is
  still granted with `allowed-once`, and the tool is remembered for the rest of that session
  ("session") or for the process ("always"), answering later asks for the same tool without a new
  card. The grant is keyed by tool name — the only subject the host exposes — so it is coarser than
  webui's command-pattern allowlist; `pattern_key`/`pattern_keys` are still not sent, so the app's
  "Allow session covers every …" sentence stays hidden. "Deny" still rejects once and remembers
  nothing.
- **A clarification re-attaches as a clarification.** `GET /api/clarify/pending` and the `initial`
  SSE payload sent only `{clarify_id}`; the app classifies a pending payload by
  `question`/`choices_offered`, so a re-attached prompt rendered as an approval card whose respond
  could never succeed. The pending record now keeps the question, the offered choice labels,
  `session_id` and `requested_at`, and the clarify stream clears the card
  (`{"pending":null,"pending_count":0}`) when the prompt resolves or times out. The answer batch now
  names the question id the host echoed, as `AskUserQuestionAnswerItem` requires, so the model sees
  which question was answered rather than an anonymous `{selected:[…]}`.
- **The model picker actually applies.** `POST /api/session/update` (the picker's call),
  `POST /api/session/new` and `POST /api/chat/start` used to drop `model`/`model_provider`; the
  chip showed a model the next turn did not use. They now resolve the client's id against the DSH
  model catalog — `@provider:`-prefixed ids are split into provider + catalog id; slash-bearing
  ids such as `deepseek/deepseek-v4.1-flash-1017` are matched as the catalog id itself — and apply
  it through `session/selectModel`, carrying the reasoning effort over when the new model offers
  it and falling back to the model's declared default (then its first level) otherwise. An
  unavailable model answers 400 with the catalog error instead of silently keeping the old one.
  `/api/models` also sends each group's `provider_id`, so the picker reports the route it chose.
- **Reasoning effort.** `projections.values.modelSelection` is `{lastUsed, next|pending}` in the
  host schema, not a flat `{provider, model, reasoningEffort}`; reading it flat made the GET always
  report `medium` and made every POST reach `session/selectModel` without a provider or model, so
  each change was rejected with a validation error the app showed as a failed request.
- **Effort levels** now come from the model catalog (`off/low/medium/high/max` for this
  deployment) instead of a hard-coded OpenAI list that advertised `xhigh`, a level the adapter
  rejects. A stale client spelling is translated (`xhigh → max`, `none → off`, `minimal → low`),
  and an impossible level answers `200 {ok:false}` listing the real ones.
- **Hot reload no longer races the port.** The plugin's disposer fired `facade.close()` without
  awaiting it, so a cordis module replacement could start the new listener before the old one
  released 9120 (EADDRINUSE). The disposer now returns the close promise, which cordis awaits.
- **Reads are bounded.** `/api/models`, `/api/workspaces`, `/api/projects` and `/api/reasoning`
  now give up after 8 s and answer a well-formed default instead of holding the connection open;
  the catalog is cached for 15 s and warmed at mount, so the first composer open is not a cold
  multi-provider query.
- `POST /api/default-model` answered twice (the handler fell through to the catch-all after
  sending its body); it now answers once and says the default lives in dsh configuration.

## [0.1.0] - 2026-11-06

First release. A DSH host plugin that impersonates a **hermes-webui** server so the stock
[Hermex](https://apps.apple.com/us/app/hermex/id6767006319) iOS app (MIT, App Store) drives a
local DeepSeek Harness agent. Six endpoints classes were derived from the client's own Swift
source rather than guessed.

### Added

- Health and auth: `GET /health`, `GET /api/auth/status`, `POST /api/auth/login|logout` with a
  scrypt-verified password, an HMAC-signed cookie and 5 attempts per 15 minutes per address.
- Sessions: `GET /api/sessions`, `GET /api/session`, `POST /api/session/new|rename|pin|archive|branch`,
  mapped onto `session/list`, `session/follow`, `session/create`, `session/rename`,
  `workspace/pinSession`, `workspace/archiveSession` and `session/fork`.
- Chat: `POST /api/chat/start`, `GET /api/chat/stream`, `GET /api/chat/cancel`,
  `GET /api/chat/stream/status`, `POST /api/chat/steer`. SSE carries `token`, `reasoning`,
  `tool`, `tool_complete`, `title`, `done` and `stream_end`, with a replay journal so a
  reconnect or an early-finishing run still delivers the whole answer.
- Human in the loop: `approval/*` and `clarify/*` bridged to the host's `approval/request` and
  `user-questions/request` cordis waterfalls. These routes always answer 200 with a pending
  body, because a 404 there silently hangs the run.
- Composer: `/api/models`, `/api/commands`, `/api/workspaces`, `/api/profiles`, `/api/reasoning`
  (GET reports the saved effort, POST applies it through `session/selectModel`).
- Media: `GET /api/media` and `/api/file/raw` serve an absolute path, a session-relative path or
  an attachment id from the content-addressed store, so agent-generated images render.
- `POST /api/chat/start` adopts the session into the workspace the client names
  (`workspace/insertSessionBefore`) — Hermex names the project one request after creating the
  session, so creation alone could never group it.
- Every other write answers `200 {ok:false, error}` instead of 404, so the app shows a message
  rather than "the server endpoint was not found".

### Notes

- The facade impersonates the **webui** stack, not the Hermes gateway stack: Hermex's main app
  speaks webui, and only the Bot screens use the JSON-RPC gateway.
- `docs/02-hermex-client-wire.md` is the implementation contract, read from the client's Swift.
- 48 tests: unit mapping, HTTP/SSE integration, host adapter and plugin-entry smoke tests.

