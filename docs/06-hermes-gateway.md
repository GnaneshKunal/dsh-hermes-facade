# 06 — The Hermes-protocol listener (port 9121)

Hermex 2.0 changed its default server kind from **hermes-webui** to a **Hermes
host** (the `hermes-agent` dashboard: REST + JSON-RPC over a WebSocket). webui
servers still work, but are marked *Legacy* and only get fixes.

This document describes the second listener in this plugin that speaks the
Hermes host contract, so the same iOS app can be pointed at DeepSeek Harness as
a native Hermes server. It is additive: port 9120 keeps serving the webui
contract unchanged.

Status: **v1.16** (2026-11-08). Chat (with context/token telemetry and image/
document attachments), sessions (including the write fence the session list needs
and the list's search), live session state (`session.active_list` with
`starting|streaming|waiting`, and `sessions.changed`), approvals, clarifications,
models, commands (including the host's `/goal`, listed in `commands.catalog`),
the goal snapshot and live control updates (`session.control.read` /
`session.control.update`), export, Tasks/cron, Memory (read/write, including an
`overwrite:false` conflict), Skills (read-only), Usage/Insights (tokens, and cost
from `dsh-cost-meter` where installed), dictation over `speech/transcribe`, the
read-only in-chat Files browser and the in-chat Git menu (reads plus
stage/unstage/revert, commit, push and branch switch behind an idle-turn guard).
The 2026-11-07 audit's wire defects (turn status, stop vocabulary, title read,
list rows, multi-field PATCH, collection 404s, source matching, `limit=0`,
capability-gated reverse requests, forwarded-client rate limiting, prompt races,
Fast/yolo honesty) are fixed in the same change.
Not implemented: session import, kanban, the Legacy insights screen, bots and the bot screen. Those answer `-32601` (socket) or 404
(REST), which the client degrades on. The full per-surface state, and the plan
for closing the gaps, are [05-compatibility-matrix.md](05-compatibility-matrix.md)
§2 and [07-v2-roadmap.md](07-v2-roadmap.md); this document is the listener's own
contract reference.

---

## 1. Why two listeners

The app decides what a server *is* by probing `GET /api/status` at add time; the
kind is stored per URL and never re-probed. One origin cannot be both kinds, so
a second port is the only way to expose both contracts side by side:

```
Hermex (iOS)
  ├── :9120  webui contract   (existing facade; marked Legacy in 2.0)
  └── :9121  Hermes contract  (this listener)
```

Both are this plugin. The gateway does not talk to DSH directly: it translates
to the **webui facade over loopback** with an internal token, so every DSH
mapping (sessions, transcript, streaming, approvals, clarify, export) exists in
exactly one place.

```
Hermex --WS/JSON-RPC--> gateway (:9121) --HTTP/SSE--> facade (:9120) --> dsh
```

The internal token is random per process and kept in memory only (both listeners
run in the DSH process), and it is accepted only from loopback; the user's
plaintext password is never stored.

---

## 2. Configuration

```yaml
config:
  gatewayEnabled: true      # false leaves only the webui listener
  gatewayPort: 9121         # port for the Hermes contract
  gatewayBindHost: 127.0.0.1
  gatewayLanHost: auto      # also bind Wi-Fi LAN + Tailscale IPv4 (plain HTTP)
```

`gatewayBindHost` is separate from `bindHost` on purpose, but the LAN policy is
shared: `gatewayLanHost` **inherits `lanHost`** unless set, so a profile with
`lanHost: auto` widens both listeners the same way, over plain HTTP (Hermex
permits insecure HTTP on a local network and on the `100.64.0.0/10` tailnet).
Set `gatewayLanHost: 'off'` to keep the Hermes listener loopback-only anyway, or
name a single address to bind just that one.

---

## 3. Boot and auth

| Route | Notes |
|---|---|
| `GET /api/status` | public. `version: "0.22.5"` (the app's gate is >= 0.21.3), `auth_required: true`, `auth_providers: ["basic"]`, `auth_flows: ["cookie"]`, stable `install_id` |
| `GET /api/health` | public liveness |
| `POST /auth/password-login` | body `{provider, username, password}`. Verifies against the same scrypt record as 9120, answers 200 `{ok:true,next:"/"}` plus `hermes_session_at`/`_rt`/`_provider` cookies. 401 bad password, 429 after 5 attempts / 15 min per address |
| `GET /api/auth/me` | requires the cookie; `{user_id, provider, expires_at, …}` |
| `POST /api/auth/ws-ticket` | requires the cookie; `{ticket, ttl_seconds: 30}`, single use |
| `POST /auth/logout` | 302 to `/login`, clears the cookies |

`install_id` is persisted at `~/.dsh/hermes-facade/install-id`. Hermex trusts a
host on first use and refuses a changed one, so it must survive restarts.

The cookie is `HttpOnly; SameSite=Lax`, with `Secure` when the request arrived
over TLS (a tailscale serve proxy sets `X-Forwarded-Proto`).

---

## 4. The socket

```
wss://host/api/ws
Sec-WebSocket-Protocol: hermes-gateway-v1, hermes-gateway-ticket.<ticket>
```

The ticket rides in the subprotocol offer and the server echoes
`hermes-gateway-v1`; a plain WebSocket client that ignores the header is
refused. The first frame is:

```json
{"jsonrpc":"2.0","method":"event","params":{"type":"gateway.ready","seq":0,
 "payload":{"replay_epoch":"<uuid>","session_authority":false,"protocol":"hermes-gateway-v1"}}}
```

`session_authority` must stay false: a value of true tells the app it is talking
to a gateway listener that owns sessions under a protocol it does not speak, and
it refuses the host. The app then sends `client.capabilities {server_requests:true}`;
accepting it is what makes approval and clarify arrive as reverse requests —
refusing it withdraws approvals silently.

### Methods

| Method | Behaviour |
|---|---|
| `gateway.ping` | `{ok:true}`; the app heartbeats with it |
| `client.capabilities` | `{ok:true, server_requests:["approval","clarify"], …}`: Hermes's `ClientCapabilitiesResult`, every flag false. The Hermes mobile app drops the socket on any other shape |
| `delegation.status`, `process.list`, `rollback.list`, `gateway.capabilities` | empty replies (no subagents, no processes, checkpoints off, no resumed handshake), so a client hides the feature instead of showing an error |
| `profiles.list` / `profiles.describe` | one Profile, `default` |
| `session.list` | every facade session in the REST row shape (`id`, `resolved_id`, title, flags, timestamps, model/cwd when known) |
| `session.most_recent` | no-op acknowledgement |
| `session.create` | creates a DSH session (optional `cwd`, `model`, `provider`) |
| `session.resume` | live state only (`messages_omitted`); the transcript is read over REST. A resumed (or created) chat's DSH session is followed (`src/hermes/foreign.mjs`), so a turn another client starts on it (DSH web UI, CLI, another phone) streams into the open chat (Hermex 2.5 #1881). Each socket follows its 4 most recently opened chats, and a closed socket stops its followers once any foreign turn they show has ended An explicit `omit_messages: false` (Redde) carries the newest 500 transcript rows |
| `session.title` | rename through the facade; omitting `title` reads the current one |
| `session.branch` | fork through the facade; refused with the host's reason when the session has no completed turn |
| `session.interrupt` | stops the running turn, including one another client started on a followed chat (DSH `session/cancel`; its `turn/end` ends it on the phone); answers `{status: interrupted|not_interrupted, interrupted}` |
| `session.steer` | queues a mid-run message |
| `session.delete` | permanent, through DSH 0.4's workspace registry; `4023` while the chat or a chat under it works, and for a chat used since DSH started, whose lock DSH 0.4 holds until it exits |
| `session.context_breakdown` | system prompt, tools and conversation tokens from DSH's `contextBreakdown` projection; `context_files` is always empty |
| `prompt.btw` | forks a `side` chat through DSH's session controller, sets it to the `read-only` preset, and asks it; the reply carries `task_id` and the answer (or the reason there is none) follows as `btw.complete`. It may use only `read`, `grep`, `glob`, `read_image`, `web_search` and `web_fetch`; every other tool (shell, MCP, subagents, `message_agent`), approval and question is refused, and it is stopped after 5 minutes. DSH keeps the fork loaded, so its source can be deleted only after DSH restarts |
| `subagent.list`, `subagent.tail` | the subagents working under the chat now, at any depth, and the last 16,000 characters one has said |
| `subagent.interrupt`, `subagent.steer` | DSH's `subagents/interruptByUser` and `subagents/prompt`, only for a subagent working under that chat; otherwise `found: false` and `rejected` |
| `subagent.roster` | working subagents per chat, for the session list; `background` is always 0 |
| `session.active_list` | `{sessions:[{session_key, status}]}` for the live dots: an accepted prompt is `starting` until the turn goes live, a running turn is `streaming`, an open approval/clarify is `waiting`, idle sessions are omitted. Another client's turn on a followed chat is `streaming` too. A promoted draft is listed under both its draft id and its stored DSH session id |
| `command.dispatch` | executes one host command through `commands/execute`: `{name, argument, session_id}` → `{type:'exec', output}` for a normal command. `/goal` is translated to DSH's grammar (`status`/`show` → status, `done`/`stop` → clear, `pause`/`resume`/`clear` unchanged, any other text an objective; DSH-only `wait`/`gate`/`draft`/`unwait` are refused). A host command error answers `-32000` with the host's wording; there is no `{type:'send'}` kickoff because DSH's own goal driver continues the goal |
| `session.control.read` | `{control:{goal:{title,status,turns_used,max_turns}}}` or `{control:{}}`; status maps `active|paused|blocked|complete` → `active|paused|blocked|done`. No loop or heartbeat keys are emitted (no DSH primitive), so the phone hides those rows |
| `session.events.since` | `{latest_seq, epoch, truncated, events}`, contiguous per session |
| `prompt.submit` | starts a turn and returns `{status: streaming|queued}`; a second submit while one runs (the phone's own or another client's on a followed chat) is queued, not refused, and starts when DSH ends that turn. Each image-upload path inside the facade uploads root (realpath-checked) becomes a native image part; the app's two-line vision reference stays in the user text so Hermex rebuilds the chip after reload |
| `images` on `/api/chat/start` | only the loopback Hermes listener may name a `path` (or send any image): a cookie request carrying at least one valid image entry answers 400, so the Legacy listener remains attachment-free and no host file can be named from a browser session. An empty array, or one whose entries all fail the mediaType/data/path filter, is ignored and the text still starts |
| `image.attach_bytes` | stages one base64 image (`content_base64`, or `data`) under the facade uploads root and queues it for the chat's next `prompt.submit`, which sends it as a native image part; answers `{attached:true, path, count, remainder, text, bytes, name}`. The bytes decide the type, not `filename`. Errors as on a Hermes host: 4015 no data, 4016 not PNG/JPEG/WebP/GIF, 4017 bad base64, 4018 over 25 MiB. A refused prompt keeps its images queued; the queue is in memory and does not survive a restart. An image sent with no text gets `[User attached image: <name>]` as its text |
| `image.detach` | drops a queued image by the `path` its attach returned: `{detached, count}` |
| `file.attach` | stages one document under the facade uploads root and answers `{attached:true, path, ref_text}`; names are sanitized, the body is capped at 25 MiB, and `ref_text` quotes the path when it contains whitespace. An invalid data URL answers `-32602` |
| `approval.respond` | `{session_id, request_id, choice: once|session|always|deny}` -> `{resolved}` |
| `request.answer` / `clarify.lock` | answers a clarification |
| `model.options` | providers/models from the DSH catalog |
| `commands.catalog` | slash commands as `pairs` + `canon`; the host-only `/goal` row includes its argument hint because `command.dispatch` is the one host command the listener executes |
| `config.set` | `model` and `reasoning` are applied through the facade. `yolo` (`on`/`off`) and `approvals.mode` (`manual`/`smart`/`off`) switch the chat's DSH permission preset through `/permission`, push a `session.info` with the new `yolo`/`approval_mode`, and answer `scope:"session"` once the host confirms; on a chat with no DSH session yet the choice is kept and applied before the first prompt, which is refused if that fails. `fast` takes Hermes's words (`fast`/`normal`, as the picker sends, or `on`/`off`, `toggle`, an empty value, `status`) and answers `fast` or `normal`; it sets the chat's dsh-openrouter-plus preset (`fastPreset`, default `fastest-standard`) on the relay its provider row points at, and is kept for a chat with no DSH session until its first prompt, and `session.info` carries `fast` with `service_tier` (`priority` or empty). `ultrafast`, `auto` and `cold` answer a key-level error, as does Fast without the plugin or on a provider it does not route, where the error names the plugin. `personality` answers a key-level error. These errors let the control revert and keep the rest of the method available |
| `setup.status` | Hermex 2.5.0's new-host banner. `{profile}` → `{provider_configured: true}` when DSH's `session/modelCatalog` lists a routable provider (`routableProviders`, else a group with models), `{provider_configured: false}` when it lists none and no provider failed to list (every DSH provider offers no models until its credential resolves), and `{}` when that cannot be told: an unreadable catalog, or no routable provider beside a provider whose listing failed. The catalog is cached for 15 s, so a key added on the host clears the banner on the next read after that. A Profile other than `default` answers `4001` |
| `plugins.manage` | Hermex 2.1.0's Settings -> Server -> Plugins, answered over DSH's plugin **bundles**. `list {profile}` answers `{plugins, user_count, bundled_count}`, one row per manageable plugin package (the desktop screen's own filter, so launch-mode bundles and packages nothing is installed under are not listed, and `toggle`/`update` refuse them): `key` the package name, `name` its display title (else the package name), `version` the package version, `description` the display description (else the package manifest's, one line), `source` `user` when the profile installed it and `bundled` when the installation supplies it, `status` from whether the profile selects it, `update_available` when DSH can replace it from a registry (a git-pinned package updates on the host). `toggle {profile, key, enable}` applies `pluginManager/setBundleEnabled`; `update {profile, key}` lists the newer versions, installs the newest valid bundle compatible with this DSH, and answers the same shape; both answer `{ok, unchanged, restart_required, gateway_reloaded, activation, name, plugin}`, `plugin` being the row read back after the change (`null` when that read fails). A read-only package, a failed or cancelled change, an overridden one, a git-pinned package and one with no update path are refused `5026`; `settings`, `install` and `remove` are refused `5026` |
| anything else | `-32601`, which the client records and uses to hide the control |

### Plugins (`plugins.manage`)

Hermex 2.1.0's Settings -> Server -> Plugins screen is driven by this one
method, answered here for the single Profile `default` over DSH's plugin
**bundles**: the plugin packages the profile composes, filtered the way the
desktop Plugins screen filters them (41 rows on this deployment, where the
earlier entry-level view listed 264 Loader composition entries such as
`include:llm`).

`list` reads `pluginManager/listBundles {}` and returns one row per package in
the client's shape, with `user_count`/`bundled_count` counted from each row's
`source`. It drops what the desktop hides: the launch-mode and profile bundles
(`dsh-base`, `dsh-web-app`, `dsh-headless`, the SDK and ACP profiles, the
terminal and worktree bundles), a bundle nothing is installed under
(`availability:"missing"`, an on-demand catalogue entry), an unselected bundle
the installation holds back (`listedByDefault:false` with neither `enabled` nor
`installed`), and one with no name. `toggle` and `update` refuse a package
outside that set, so no crafted key can switch a launch-mode bundle on a live
profile.

The row is `BundleInfo` mapped as: `key` the package name (`BundleInfo.name`),
`name` its display title (`meta.title`, else the package name), `version` the
package version (else the install target's), `description` its display
description (`meta.description`, else the bundle's own, flattened to one line),
`source` `user` when `availability` is `profile` (the profile installed it) and
`bundled` when the installation supplies it, `status` `enabled`/`disabled` from
`BundleInfo.enabled`, `update_available` true exactly when `BundleInfo.update`
is `registry` (a git-pinned package updates to a commit on the host, so it
advertises no Update button; the field is absent when DSH cannot replace the
package at all), and `settings_schema` empty because DSH packages declare no
settings form.

`toggle` finds the package by name and applies `pluginManager/setBundleEnabled`
with `{name, enabled}`. It answers `unchanged` as `!changed`; `restart_required` is
true only when the host reports `application:"restart-required"` (it could not
apply the change live, so it lands at the next start); `gateway_reloaded` is always
false; and `plugin` is the row read back after the change (`null` when that read
fails, which makes the client take its own `read()` fallback). A package whose
`readOnlyReason` is set, a failed or cancelled change and an `overridden` one are
all `5026`: the read-only sentence is built here from DSH's reason, while the other
two carry DeepSeek Harness's own wording, and `overridden` is refused rather than
reported as applied because a higher-priority layer keeps the package as it was.

`update` is the phone's Update button and now works for a registry package: DSH
lists the newer versions (`pluginManager/listVersions` with `{name}`), takes the
newest that is still a bundle and compatible with this DSH version (`bundle:true`,
no `incompatible` marker), installs it (`pluginManager/updateBundle` with
`{name, version, options:{registry}}`), reads the row back and answers the same
reply shape as `toggle`. Nothing newer answers `ok` with `unchanged`, because the
question is whether a newer version exists. There are two refusals, both `5026`: a
git-pinned package (`update:"git"`) moves to a commit on the host and has no
registry version to install, and a package with no update path at all (the
installation supplies it, or it was installed from a path, so `update` is absent)
cannot be replaced through this surface. A `listVersions` reply that is `refused`
is `5026` carrying its reason.

Errors: a key that no longer exists is `4020`, malformed params `4021`, an unknown
Profile `4064`, and `settings` is refused `5026` because DSH packages declare no
settings form. When the host mounts no pluginManager
service at all, `plugins.manage` answers `-32601`; only a real capability refusal is
remembered as "no service", while a transient invocation failure is retried on the
next call. Hermex 2.1.0's Settings row is unconditional, so that answer becomes its
"Couldn't Load Plugins" screen and the host reports that it cannot manage plugins
rather than drawing a broken list.

`GET /api/dashboard/plugins/catalog` is the Discover tab: the plugins of the index
URLs configured in DSH (Plugins -> Discover), read through DSH's optional plugin
market (`pluginMarket/search`, `src/hermes/plugin-catalog.mjs`). It is sent whole and
gzipped, because the app searches what it was sent; a plugin with no version for
this DSH is left out. `sha` is the version DSH would install and comes back as
`ref`. `requires_hermes` is empty: the app compares it with a Hermes release. No
plugin market answers `404`, no configured index an empty catalog, and no readable
index `502`.

`install` takes `{catalog_name, ref?, enable, force?}` or `{identifier, enable}`.

- A catalog install must match a version in a configured index. DSH is told the exact
  package and version to expect and undoes the install if anything else arrives.
- An installed plugin answers `5026` "already exists", on which the app offers
  Replace (`force`); that goes through `updateBundle`.
- `identifier` is the app's repository field: `owner/repo`, its GitHub URL, or a
  scoped npm package. Anything else is refused. There is no version check here.
- A package that wants to run install scripts is refused. Scripts can only be allowed
  in DSH.

`remove` uninstalls what the user installed. What DSH ships, and this facade itself,
are refused.

### Events

Every event is `{"jsonrpc":"2.0","method":"event","params":{type, seq, session_id, payload}}`
with **per-session**, contiguous `seq` starting at 1. A socket is sent a session's
events once one of its requests has named that `session_id` (or a reply has, for a
new chat), so one device does not stream another's chats. `request.cancel` goes to
every socket, as the cards do. `eventScope: all` sends every socket everything.
Screens admit their own session only; sequence gaps make the client rebuild from a snapshot, so the ring
(`src/hermes/events.mjs`) keeps 5000 events per session in the quiet state. An
**active turn pins its first event** (bounded at 20,000 events), so a cursor
inside the turn replays contiguously even when the turn is far wider than the
quiet ring; after settle the ring trims back to 5000. A cursor before the turn
start, a cold open (cursor 0), or a runtime/epoch change still answers
`truncated` and the Hermex client rebuilds from the persisted transcript, which
does not yet contain the in-flight rows. A turn over 20,000 events falls back to
honest truncation. The exceptions are the change events `sessions.changed`,
`cron.changed`, `projects.changed` and `skills.changed`: they are process-wide
(no `session_id`, `seq:0`, `payload:{}`) and live-only, because a screen that
missed one re-reads its catalogue when it reappears or returns to the
foreground. Hermex 2.5 matches them on `params.type` alone on the socket it
already holds; there is no subscribe call (`HermesChangeFeed.swift:32`,
`SessionListViewModel.swift:1671`). The last three come from DSH's own signals
(`src/hermes/changes.mjs`, `src/host.mjs` `onChange`), so a change made in the
DSH UI or by an agent tool reaches the phone as well as one the phone made, and
each type is coalesced to at most one frame per 250 ms. Every attached socket
redeemed a ticket, and this host serves one profile, so every socket gets them.

| Type | Payload |
|---|---|
| `session.info` | `{session_id, running, turn_started_at}`; `running:false` settles the turn |
| `message.start` | `{role:"assistant"}` for the phone's own turn. For another client's turn on a followed chat, `{role:"assistant", turn_id}` after `session.info {running:true}`, sent once DSH has appended the turn's `user/message` (or on its first output if it has none). The prompt is never in a frame: the client reads the newest transcript rows once and shows the one unseen user row (`HermesChatTurnCoordinator.swift` `showSavedPrompt`). `turn_id` makes it wait for `session.info {running:false}`, sent after `message.complete` when DSH's `turn/end` arrives. A turn already running when the chat opens is adopted without a `message.start`, because the resume snapshot already began it |
| `message.delta` | `{text}` |
| `message.interim` | `{text, already_streamed}` |
| `reasoning.delta` | `{text}` |
| `tool.start` | `{name, args, tool_id}` |
| `tool.complete` | `{name, tool_id, result, is_error?}` |
| `session.title` | `{session_id, title}` |
| `sessions.changed` | `{}`; broadcast on turn start/end and request open/settle, no replay |
| `cron.changed` | `{}`; on DSH's `schedule/changed`: Task create, edit, pause/resume, delete, and a run starting (its delivery persisted) or reaching idle. Tasks re-reads `/api/cron/jobs` |
| `projects.changed` | `{}`; on a `workspace/follow` `upsert`/`remove`/`order`/`replace` increment (a lane added, removed, renamed, reordered or refiled; pin/archive moves are not lanes). The cached workspace baseline is dropped first so `projects.tree` answers fresh; a reopened follow stream announces once for what it missed |
| `skills.changed` | `{}`; on DSH's `skills/change` registry invalidation (a provider, runtime contribution or watched skill directory changed). Skills re-reads `/api/skills` |
| `session.control.update` | `{control:{goal:{title,status,turns_used,max_turns}}}` or `{control:{}}` after a successful `/goal` command; the same snapshot `session.control.read` returns, no loop/heartbeat keys |
| `session.usage` | `{usage: {input, output, context_used, context_max}}`; the live context ring, sent with the assistant message and again inside `message.complete`. No `estimated_cost`: chat telemetry has no pricing; the Usage screen reads cost from `dsh-cost-meter` instead |
| `message.complete` | `{status: complete|error|interrupted, text, usage?}`; `usage` is `{input, output, context_used, context_max}` |
| `request.cancel` | `{id, method, reason}`; withdraws an unanswered card |
| `status.update` | `{kind: "compacting", text}` when DSH appends `compaction/start` inside the turn and `{kind: "compacted", text}` on its `compaction/end`; Hermex 2.5.0 reads the kind and draws "Compacting context · …" in between (it also ends the label on the turn's next output). A compaction outside a turn is not followed, so it is not shown |
| `notification.show` / `notification.clear` | only the failed-compaction notice: a `compaction/end` carrying DSH's `error` publishes `{key: "compaction.failed", text: "Context compaction failed: <first line>", level: "warn", detail?}` (`detail` is the whole error chain when it is longer than the first line), sticky, and the session's next committed compaction clears that key. The host's other notices (credits, slow agent start, `model_switch.dropped`, `/login`, low disk, plugin messages) are not sent: `config.set model` applies at once and is never deferred, so no pick can be dropped, and DSH has no credits band, start timer or sign-in link on this path |

Reverse requests: `approval` (`request_id, command, description, choices`) and
`clarify` in the single-question legacy shape (`request_id, question, choices,
multi_select`) — the client decodes that as well as the contract's
`questions:[{qid,…}]` batch. The client answers with `approval.respond`,
`request.answer` or `clarify.lock`; a turn that ends withdraws whatever is still
open. A socket is only sent a reverse request after it advertises
`client.capabilities {server_requests:true}`; the stock client does that
immediately after `gateway.ready`. A socket that never advertised receives no
card, but can still see it in `open_requests` and answer by RPC. A raw JSON-RPC
response to a request frame settles the request and publishes `request.cancel`
with reason `resolved`, like the `approval.respond`/`request.answer` path.

---

## 5. REST surface

| Route | Behaviour |
|---|---|
| `GET /api/sessions` | `profile, order=recent|created, archived=exclude|only|include, limit, offset`; `scheduled=1` answers empty (no cron rows are exposed) |
| `GET /api/sessions/search` | `q`, `limit<=100`, `profile`, `source`/`sources`, `exclude_sources`, `content=false`; `{results:[row with match_type]}`. Host content rows carry no excerpt: DSH's search API exposes no author, and Hermex drops a snippet without a role; the webui `sessions` rows keep `match_preview`, so the Legacy listener shows excerpts. DSH returns at most 20 content hits, so the id/title lanes fill the rest of the 1–100 clamp. An empty query is `{results:[]}`; a source DSH cannot satisfy (`cron`) honestly matches nothing |
| `GET /api/sessions/{id}` | one row, 404 when unknown |
| `GET /api/sessions/{id}/messages` | `order=latest|oldest, limit<=500, offset`; rows in the transcript shape (`role, content, timestamp, row_id, tool_calls…`). The newest page widens backwards to the closest row with text when the requested window is tool/reasoning-only, at least `limit` rows and possibly as wide as the history window, so Hermex's anchor-based projection cannot render a long tool turn as an empty chat; older pages still start after the returned rows. The facade's top-level tool results are re-materialized as `role:"tool"` rows after their assistant row (with `tool_call_id`, `tool_name`, result snippet and `is_error`), because Hermex's canonical projection builds tool cards only from those rows. While a turn is active, tool rows still only in the event ring are appended too, so a **cold open** (cursor 0, no replay) can render the current step before it settles. The live key is resolved through the same draft → stored alias `session.active_list` uses, and only events at or after the pinned turn floor qualify |
| `PATCH /api/sessions/{id}` | `title`, `pinned`, `archived` through the facade's rename/pin/archive routes. A `request_id` + `expected_revision` pair is validated: a stale pair answers `409 revision_conflict`, half a pair `409 mutation_identity_required`, neither is applied bare for an older client. `unread` is refused (DSH has no flag) |
| `DELETE /api/sessions/{id}` | the same as `session.delete`; 409 while busy, 400 with the reason otherwise |
| `GET /api/sessions/{id}/mutation-snapshot` | `{session_id, exists, runtime_revision}`, the revision the phone reads before every rename/pin/archive. Without it the client rethrows the catch-all 404 and every list action fails. Unknown sessions answer `exists:false` |
| `GET /api/sessions/{id}/export` | forwards the facade's JSON transcript download |
| `POST /api/sessions/import` | 400: DSH cannot inject a transcript, so Move to Hermes cannot land here yet |
| `GET /api/cron/jobs` | a bare array of jobs (`id`, `name`, `prompt`, `schedule`, `schedule_display`, `enabled`, `state`, `next_run_at`, `last_run_at`, `live_execution`), one per DSH schedule. `live_execution` is `null` when idle and `{session_id, started_at}` while a run is live: a fresh-session Task's latest delivery session is running (`session/list`), or a reused-session Task reports `executionActive`. After a Stop the facade made, a run whose session ended with `turn/end` `aborted` adds `last_status: cancelled` and `latest_execution {status: cancelled, error: <DSH cancel cause>}` (in memory; a restart forgets it) |
| `POST /api/cron/jobs`, `PUT /api/cron/jobs/{id}`, `POST …/{pause,resume,trigger}`, `DELETE /api/cron/jobs/{id}` | create/edit/lifecycle against the schedule service. Local delivery only: a non-local `deliver`, or non-empty `model`/`provider`/`skills`, answers 400 with the reason; `catch_up: true`/`null` is accepted as DSH's fixed policy (one run of the latest missed occurrence, no backlog) and `catch_up: false` answers 400 `catch_up: …`; a trigger whose schedule reports a pending execution answers 409. Schedule text must satisfy DSH: five numeric cron fields, `every` ≥60 s, `daily`/`weekdays`/`weekly` at HH:MM (stored as HH:mm:ss, ISO weekdays), an ISO time with an offset, or DTSTART+RRULE; invalid text or a host `schedule/input-invalid` answers 400 |
| `GET /api/cron/jobs/{id}/runs`, `GET /api/cron/delivery-targets` | run rows from the schedule's delivery history (`id` is the target session, `started_at`/`ended_at`, `is_active`), and `{targets:[local]}`; a run the facade stopped is titled `CANCELLED · <reason>` |
| `POST /api/cron/jobs/{id}/cancel` | Stop (Hermex #1872): `{cancelled: true}` after DSH's `session/cancel` on a fresh-session Task's running delivery session; the schedule, pause state and next run are untouched. No live run, or a run in a reused (shared) session, answers `{cancelled: false, detail}`: cancelling a shared chat's turn could stop the user's own work and DSH keeps the inbox. Unknown Task 404 |
| `GET /api/config` | `{platform_hints:{}, profile, memory:{memory_enabled:true, user_profile_enabled:false, limits}}`; only the memory block is meaningful, and the app's platform note is advisory and not stored |
| `GET /api/profiles/{name}/soul`, `PUT …` | `{content:"",exists:false}` for `default`; a PUT answers 400 (this host has no SOUL.md) |
| `GET /api/files/read?path=…`, `POST /api/files/upload` | Memory's managed file routes. Only a path ending `/memories/MEMORY.md` is served, as `$DSH_HOME/AGENTS.md` in a `data_url` (a missing file is 404); `/memories/USER.md` and every other path are 404, so this is not a second file browser. Upload saves that same path through the same suffix check: base64 `text/plain`, empty content clears, 2 MiB cap, atomic 0600 temp + rename, `{ok:true}`. `profiles.list[].path` is the absolute `$DSH_HOME` path; only the suffix is ever opened |
| `POST /api/audio/transcribe?profile=` | JSON `{data_url, mime_type}`. WAV (`audio/wav|x-wav|wave`) is forwarded; `audio/m4a|mp4|aac` (and any other audio type) is converted to canonical 16 kHz mono PCM16 WAV with `/usr/bin/afconvert` on darwin or `ffmpeg` when present, then sent to DSH `speech/transcribe`. Answers `{ok:true, transcript, provider?}`; an empty transcript is a real silence. Malformed/too-large audio, a missing converter, conversion failure, provider refusal or an unmounted speech Remote answer 400 with a detail (no transcript); an unknown profile is 404; an unexpected failure is 500 `Transcription failed`. Bounds: 25 MiB recording / 36 MiB body |
| `POST /api/audio/speak?profile=` | JSON `{text}` (10,000 characters at most). Answers `{ok:true, data_url, mime_type:"audio/wav", provider}`, where `provider` is the model and voice. A refusal (no key, guardrail, credits) is 400 with the reason; a provider that sends nothing is 502, one that stalls 504 |
| `WS /api/audio/speak-stream?ticket=` | In: `{text}` frames, then `{done:true}`; `{stop:true}` or a disconnect stops the provider too. Out: `{type:"start", sample_rate, channels}`, binary 16-bit PCM, `{type:"end"}`. A failure closes with 1011 rather than Hermes's `fallback`, which would make Redde ask for the same failing clip again and skip streaming for ten minutes |
| `GET /api/analytics/usage`, `GET /api/analytics/models` | `{totals:{total_input,total_output,total_cache_read,total_sessions, total_estimated_cost?}, daily:[{day,input_tokens,output_tokens,cache_read_tokens,sessions,estimated_cost?}], period_days}` and `{models:[{model,provider,input_tokens,output_tokens,cache_read_tokens,sessions,estimated_cost?}], period_days}`. `days` is a rolling window (`days=1` is Hermex's "24 hours", #1690): a session counts when its `updatedAt` is inside it. Tokens come from cached session projections; DSH has no per-day ledger (a session's cumulative tokens land on the host-local day of its last prompt when that prompt is inside the window, otherwise of its `updatedAt`, so no daily row precedes the window), and archived/subagent sessions are included (a model-less session counts in totals/daily but adds no model row). When `dsh-cost-meter` is installed, `costMeter.getBillingStatistics` supplies total/daily/model cost over its retained ledger in USD (the plugin's display currency does not change it; the query uses the host-local day the ledger writes, so a rolling window costs every whole day it touches and `days=1` is yesterday plus today; empty-date zero entries are dropped and cost-only rows carry zero tokens); without it the cost fields are absent. `insights.get` returns `{messages:0}` because DSH exposes no message count |
| `GET /api/profiles/active` | the single Profile |
| `GET /api/profiles` | one row per profile (main, then each bot) in Hermes's `_profile_to_dict` shape, `path` the bot's folder |
| `GET /api/skills` | a bare array of DSH's catalogue for the newest session (`name`, `description`, `enabled: true`); no sessions means `[]` |
| `GET /api/skills/content`, `PUT /api/skills/toggle` | `{name, content, path}` for a catalog skill (404 only when the name is not in the catalogue). A filesystem skill reads its SKILL.md; a package/bundle skill has no catalog `path`, so its `assets/*.md` is located in the profile/global packages, and a pathless skill with no asset falls back to its catalogue description rather than 404ing. The toggle answers 400 (DSH has no skill-disable primitive) |
| `GET /api/models`, `GET /api/commands` | the catalogs |
| `GET /api/fs/list?path=` | one chat folder: `{entries:[{name, path, isDirectory}]}`. An unreadable folder is a well-formed 200 `{entries:[],error:...}`. The host's hidden caches (`.git`, `node_modules`, `dist`, …) and credential stores (`.env`, `.git-credentials`, `mcp-tokens/`, …) are not listed |
| `GET /api/fs/read-text?path=` | `{binary, byteSize, language, path, text, truncated}`; only the first 512 KiB is read (the facade's `max_bytes`), a source over 64 MiB answers `413 File too large`, and a binary file answers `binary:true` |
| `GET /api/fs/download?path=[&session_id=]` | the file's bytes and content type. One byte range answers 206 (416 when unsatisfiable); ranges and files over 64 MiB are streamed from disk. A relative `path` resolves against `session_id`'s folder and is then fenced; `attachment:` refs answer 400; a directory answers 400 `Path points to a directory` |
| `GET /api/media?path=[&session_id=]` | the same fenced bytes and content type for Hermex's transcript media: a Markdown image whose destination is an absolute raster path is resolved by the app through this route. Aliases `/api/file/raw` for Quick Look. No Tailscale/DSH-web URL is involved |
| `GET /api/fs/git-root?path=` | `{root}`: the repository holding the chat's folder, or `null` outside one |
| `GET /api/git/status?path=`, `/api/git/branches?path=`, `/api/git/review/list?path=&scope=[&base=]`, `/api/git/review/diff?path=&file=&scope=[&base=][&staged=]`, `/api/git/file-diff?path=&file=`, `/api/git/review/rev-parse?path=[&ref=]`, `/api/git/review/commit-context?path=` | read-only git for that root: status (branch/ahead/behind/flags/rows and a `totals` block), changed files per scope, per-file patches, branch rows, sha, and the staged diff + recent subjects the commit-message helper reads. A credential file is filtered from the rows and its patch answers `403`. A non-repository answers the host's empty shapes |
| `POST /api/git/review/{stage,unstage,revert,commit,push}`, `POST /api/git/branch/switch` | stage/unstage/revert take `{path, file}` (the app prefixes a file with `:(literal)`; unstage also accepts no file for the whole index) and answer `{ok, git:<status>}`. Commit takes `{path, message, push?}` and answers `{ok, commit:<7-char sha>, status}`; nothing staged or a conflict is `409`. Push answers `{ok, message:null, status}` and sets `origin` as the upstream when none is configured. Branch switch takes `{path, branch}` and answers `{ok, status, branches}`. **Every write** answers `409` while a turn started on this listener is running (the guard cannot see GUI/scheduler turns); a bad ref/path/symlink/credential path is `400`/`403`; `worktrees` → `{worktrees:[]}` |
| `GET /api/git/review/ship-info?path=`, `GET /api/git/gh-auth[?path=]`, `POST /api/git/review/create-pr` | the host's GitHub CLI. `ship-info` answers `{ghReady, pr}`: `ghReady` is true only when `gh` is on PATH and `gh auth status --hostname <host>` succeeds for the host of the branch's push remote (else `origin`, else the first remote that names a host). `pr` is `{number, url, state, title, isDraft, baseRefName, headRefName}` from `gh pr view` for the current branch, or `null`. Hermex offers Create Pull Request when `ghReady` is true, `pr` is null, HEAD is attached and the branch row has `isDefault:false`. `gh-auth` answers `{available, authenticated, host}` (github.com when no repository is named). `create-pr` takes `{path}` only (HermesREST.swift:435), pushes the branch like `review/push`, runs `gh pr create --fill` and answers `{ok, url}`. It answers `409` during a turn, on the default branch or on a detached HEAD; a missing or signed-out `gh`, a failed push or a `gh` failure is `400 {detail:"gh pr create failed: …"}`. gh's text is kept (the app looks for `already exists` and then shows the existing PR), but token values, token-shaped strings, lines naming `GH_TOKEN`, URL credentials and the repository/home paths are removed. `gh` runs with `execFile`, timeouts of 10 s per read and 45 s each for the push and the create (inside the app's 120 s request deadline), prompts off, and `GH_REPO`/`GH_HOST`/editor/browser/debug variables stripped |
| `POST /api/chat/image-upload` | stages one base64 image (PNG/JPEG/WebP/GIF, ≤20 MiB) under the facade uploads root and answers `{ok:true, path, name, bytes, mime_type}`; the leaf extension follows the declared MIME, not the client filename. The route has its own 32 MiB request cap; the image itself reaches the model by path, so the 2 MiB `/api/chat/start` body is not involved. A malformed data URL answers 400 and an over-cap body 413 |
| `GET /api/files/*` | **not implemented** (404) |

The three `/api/fs/*` routes share one fence: the client's path (absolute, or
relative to `session_id`'s folder) must realpath inside a chat folder (DSH
workspaces, known session folders, and a draft's chosen folder). The facade's
uploads root (default `~/.hermes-uploads`) is added as a chat root so an
uploaded image or document can be previewed; its filenames are generated and
sanitized, and it holds only uploads. The facade
state directory, `$DSH_HOME`, `~/.ssh`, `~/.aws` and `~/.gnupg` are never
served, even if a chat folder were opened inside one; a symlink resolves first,
so it cannot point out. Credential material the host's own Files guard refuses
(`.env`, `.env.*`, `.envrc`, `.git-credentials`, `auth.json`, `credentials`,
`config.yaml`, the four secret-cache stores, and any `mcp-tokens`/`pairing`
component, or `.ssh`/`.aws`/`.gnupg`/`.dsh`) is refused wherever it sits, and the
same names plus the host's build/VCS caches are hidden from a listing. A denied path answers
`403 {"detail":"Path is outside the session workspace"}`; credential material
answers `403 {"detail":"Access to sensitive files is not allowed"}`.

The Git routes share the same instinct at a different boundary: the
client names the repository root, which normally sits *above* the chat folder, so
the Git scope admits that top-level only when it really is the git root of an
allowed folder. A `file` is realpath-checked inside that root, a symlink is
refused, `base`/`ref` must be revisions (a query cannot inject a git option), a
deny-root or `.ssh`/`.aws`/`.gnupg`/`.dsh` component is hidden and its patch
answers `403`, and the all-add fallback runs only for an untracked file.

---

## 6. What the phone shows

- **Works:** chat with tokens, thinking, live tool cards, stop, approvals
  (once/session/always/deny), the context ring (context used/max and input/output
  tokens; no cost, because DSH has no pricing), clarifications, session list,
  open, rename, pin,
  archive (the write-fence route above is what lets those three work), live
  Working/Needs-you state (including the `starting` edge), the goal menu
  (create/edit/pause/resume/clear through the host's `/goal`, and a goal
  snapshot; loop/heartbeat are absent), branch, export, model picker, slash
  commands, the session list's search, the in-chat
  Files browser (`session.info.terminal_backend:"local"` plus the fenced
  `/api/fs/*` routes), the in-chat Git menu (status, changes, diffs, branches
  and the writes above)
  and the Tasks screen (list/create/edit/pause/resume/trigger/delete and run
  history; local delivery only), Memory (the global `$DSH_HOME/AGENTS.md` as
  MEMORY.md, read and atomically saved; an `overwrite:false` save against an
  existing file is 409), Skills (the DSH catalogue and each
  skill's SKILL.md; the toggle is refused), dictation over `speech/transcribe`
  (m4a converted to canonical WAV) and Usage/Insights (tokens and sessions, plus
  cost from `dsh-cost-meter` where installed; the Messages total is approximate 0).
- **Partial:** the session rows carry no `preview`; Fast needs dsh-openrouter-plus and
  an OpenRouter provider routed through it, and is refused otherwise, so its control
  reverts instead of showing a false state. Git writes are wired, but push needs
  a configured push remote (or `origin`) and non-interactive credentials, commit
  hooks have a 60 s timeout, and the idle guard refuses while a turn started on
  this listener runs (it cannot see GUI/scheduler turns), not only a turn in that
  repository. The goal menu has no loop/heartbeat rows (no DSH primitive) and
  DSH-only verbs are refused; `session.control` stays unavailable. Dictation needs a WAV
  converter (`afconvert` on macOS, `ffmpeg` elsewhere) and the stock speech
  Remote's 4 MiB/120 s default can refuse a recording the route's own 25 MiB
  bound allows; spoken replies go through OpenRouter (`/api/audio/speak`).
- **Empty/absent:** Kanban, the live bot screen (the full upstream-blocked catalogue is [docs/08-upstream-gaps.md](08-upstream-gaps.md)).
  Those screens exist on a Hermes host; here they have no backend, and
  unimplemented methods make their controls hide rather than error (the sidebar
  toggles for Tasks are local, so that screen shows its
  own error; Kanban's config 404 gives the clean "unavailable").
- **No "Move to Hermes" invite:** the app offers that only for servers it
  classified as webui. A Hermes-kind server never shows it. The webui entry on
  9120 still does; its X dismisses the invite permanently.

---

## 7. Exposure

Tailnet only, one rule per listener:

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:9120   # webui (existing)
tailscale serve --bg --https=9444 http://127.0.0.1:9121   # Hermes
tailscale serve status
```

Or, with `gatewayLanHost: auto`, skip the proxy entirely and use the raw address
the phone already uses for :9120:

```
http://<lan-ip>:9121          same Wi-Fi
http://100.x.y.z:9121         tailnet, plain HTTP
```

Then in Hermex: **Add server** -> `https://<machine>.<tailnet>.ts.net:9444` (or
the plain-HTTP address above) -> the same password. It is filed as a Hermes server; the 9120 entry stays as the
Legacy webui one. Add the two as separate servers; do not point one URL at both.

Removing the rule: `tailscale serve --https=9444 off` (never `serve reset`).

---

## 8. Verifying a build

```bash
curl -s http://127.0.0.1:9121/api/status
# {"version":"0.22.5","auth_required":true,"auth_providers":["basic"],"install_id":"…"}

cd ~/self/dsh-hermes-facade && npm run check && npm test
node scripts/standalone.mjs --port 9199 --gateway-port 9198
# hermes-facade (standalone, MOCK agent) on http://127.0.0.1:9199
# hermes-gateway (standalone, MOCK agent) on http://127.0.0.1:9198
```

`test/hermes-gateway.test.mjs` drives the whole contract with a real WebSocket
client: status, login, ticket, `gateway.ready`, capabilities, session list,
REST paging, the session write fence (snapshot, stale revision, half identity,
bare write), a streamed turn and an approval answered as a reverse request.
The full surface state and the plan for the missing screens are
[05-compatibility-matrix.md](05-compatibility-matrix.md) §2 and
[07-v2-roadmap.md](07-v2-roadmap.md).

---

## 9. Known gaps and risks

1. **No session import.** Move to Hermes cannot use this host as a destination
   until DSH can accept a transcript. The webui side also refuses
   `/api/profile/switch`, so a move cannot even read its source yet.
2. **No kanban/bots.** Each is a separate backend (and DSH has no kanban store
   at all). Skills is read-only: the catalogue and SKILL.md come from DSH, the
   disable toggle is refused, and the list is the newest session's composition. Memory is read/write and global: it shows and saves `$DSH_HOME/AGENTS.md`
   as MEMORY.md, has no USER.md or soul, and does not show the
   per-workspace AGENTS.md chain. Files is read-only; Git supports the writes in
   its row above; Tasks writes go
   to DSH schedules, but delivery is local only, model/provider/skills are
   refused, and a run is a session/delivery record rather than a host output file.
3. **One Profile.** Everything is filed under `default`; DSH has agent presets,
   not Profiles.
4. **Version claim.** We report 0.22.5 to clear the gate, but only implement the
   subset above. Unimplemented methods are answered honestly with -32601.
5. **Protocol drift.** The client pins 0.22.5; the contract at HEAD already has
   more methods. Re-read `/tmp/hermex` (the client source) before chasing a new
   build; do not implement from the 261-method OpenRPC document.
6. **No persisted-turn receipt; chat telemetry has no cost.** `message.complete`
   now carries `usage` and a live `session.usage` fills the ring, but
   `partial`/`persisted_turn` are absent (DSH does not expose the saved row ids),
   and chat payloads carry no cost. Usage/Insights reads cost separately from
   `dsh-cost-meter` where it is installed, so the ring/turn stay token-only.
7. **The Legacy file browser is still unfenced.** The `:9121` Files routes use the
   shared realpath fence (chat folders only, state and secret directories denied),
   but `:9120`'s `/api/{list,file,file/raw,media}` accept any absolute path, as
   they always have. Any new file surface must use the fence; tightening `:9120`
   is separate.
8. **Attachments are staged, not native files.** Images become native image
   parts but keep the app's `[The user attached an image: …]` two-line reference
   in the user text (Hermex strips it into the chip; the model also gets the
   bytes), while a document is a text `@file:<path>` reference and a shared
   uploads root; DSH's native file part needs a `fileUploads/upload` receipt,
   which the host adapter does not broker yet. Local delivery only; the app's
   attachment chips read the same absolute path through `/api/fs/download`.
   The uploads root is append-only for this version (no pruning job), so treat
   it as local user data.
9. **Two ports, two servers on the phone.** Kind is fixed per URL, so the same
   host:port cannot be both. Keep the webui entry as the fallback until the
   Hermes one covers what you use.
