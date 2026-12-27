# Upstream gaps: what Hermex asks for and DSH does not provide

This page is the durable answer to "why is this missing?" for every surface
where the phone shows a control or a field that this host cannot honestly
serve. It is deliberately separate from the happy-path contract in
[docs/06-hermes-gateway.md](06-hermes-gateway.md): if a feature is absent because
DeepSeek Harness has no primitive, it is recorded here with the evidence and the
smallest upstream change that would unlock it.

**Last audited:** 2026-12-16, against DSH 0.3.0-rc.2 and the Hermex 2.5 client.
When DSH gains a primitive, move the row to "supported", add the route/method,
and keep the old evidence in the PR/CHANGELOG rather than deleting it silently.

## 1. Status key

| Key | Meaning |
|---|---|
| **UPSTREAM** | DSH has no primitive; the facade cannot implement this without faking data. The phone shows an honest refusal, an empty state, or hides the control. |
| **CLIENT** | The host has the data, but the Hermex client does not decode/use it on this wire (or hardcodes a value). A client change is the unblock. |
| **FACADE** | DSH has the underlying service; this facade still needs a store/mapping/design. This is our work, not an upstream gap. |
| **NON-GOAL** | Deliberately outside the Hermes host contract (external relay, screen, or client-only feature). |
| **LIMIT** | Implemented, with a documented bound/provider default rather than a missing primitive. |

## 2. At a glance

| Surface | Hermex expectation | DSH reality | Facade today | Status | Smallest unblock |
|---|---|---|---|---|---|
| **Session preview** | the first user prompt, flattened to one line, as an untitled row's fallback title/search text | the session list carries no message text. `SessionSummary` has no preview; the real first prompt exists only in the internal `titleInput` projection, registered without a wire view. The wire `title` is the LLM title. | `preview` is accepted in the row shape but never fed; absent is a lossy nil in the client | **UPSTREAM** | register a client-visible first-prompt summary projection in DSH (or accept a bounded facade cache, not recommended for a list refresh) |
| **Chat cost** | the context ring's Cost row and per-turn cost | DSH reports tokens, not prices. `dsh-cost-meter` adds a USD ledger for the Usage screen; the Hermex chat path hardcodes `estimatedCost: nil` on both `session.usage` and `message.complete` | Usage/Insights carries cost when the plugin is installed; the Hermes chat ring does not | **CLIENT** (and a plugin for the data) | Hermex must decode `estimated_cost` on the Hermes frame path; the Legacy SSE path already does |
| **Session title / name** | rename and display | works via `session.title` / the write-fenced PATCH | works | **SUPPORTED** | — (not the same thing as `preview`) |
| **Goal** | `/goal` create/edit/pause/resume/clear and a goal snapshot | a real goal domain exists (`@deepseek-ai/dsh-goal`, `dsh-command-goal`) and `commands/execute` resolves a live agent | works: `command.dispatch` runs the host's `/goal`; `session.control.read` returns `{control:{goal:{title,status,turns_used,max_turns}}}`. `done`/`stop` map to clear; `wait`/`gate`/`draft`/`unwait` are refused. Loop/heartbeat are absent, and `session.control` stays unavailable | **PARTIAL / UPSTREAM** | goal works; a loop/heartbeat primitive is still missing |
| **Goal loop / heartbeat** | Pause/Resume in the goal menu | no loop/heartbeat primitive; only the goal phase/activation exists | absent/null; controls must hide or refuse | **UPSTREAM** | a DSH loop/heartbeat domain; do not emulate it with a cron job |
| **Bots** | create/configure a Profile-bot, hidden bot chats, soul | `agentPresets/*` is read-only; no profile store or writable soul | the facade keeps bots in `bots.json` and adds the soul through a DSH system-prompt section; per-bot tools, skills and MCP servers report `applied:false` | **SUPPORTED** (per-bot tools, skills, MCP servers: not applied) | — |
| **Bot messaging** | an @mentioned agent is reached with the host's `message_agent` tool | no such tool; `dsh-interconnect` sends to session ids, not bots | the facade registers `message_agent` and delivers into the target bot's chat; answers go back by the chat id the message names | **SUPPORTED** (other machines: **NON-GOAL**, Desktop relay) | — |
| **Side tasks (`/btw`, `/background`)** | side question and background runs | in-process `sessionController.forkSession` with `origin: side` since DSH 0.4 | `/btw` works; `prompt.background` absent | **PARTIAL** | — |
| **Delegated work** | subagent list/tail/interrupt | `subagents.listDescendants`, `subagents/interruptByUser` | works | **SUPPORTED** | the creation time in `listDescendants` rows |
| **Chat edit / regenerate / retry / undo / clear / `/rollback`** | rewind the transcript and re-run | no user transcript-truncation or checkpoint primitive | these controls append or answer 404/400 | **UPSTREAM** | a DSH transcript truncate/rewind primitive |
| **Compress** | `session.compress`, optionally with a focus topic | DSH `/compact` compacts history; it takes no focus topic | `session.compress` runs `/compact` and maps the result to `compressed`/`aborted`; a `focus_topic` is refused | **SUPPORTED** (focus topic: **UPSTREAM**) | a focus/instructions argument on `/compact` |
| **Session origin / hide CLI sessions** | each row says where it came from (phone, CLI, web, Task), and a switch hides CLI sessions | `SessionSummary` carries no origin | no origin field; the switch has nothing to filter on | **UPSTREAM** | an origin field on the session summary (#1689) |
| **Steer one delegated worker** | send a message to a single subagent | `subagents/prompt` with `delivery: steer` | works for continuable subagents | **SUPPORTED** | — |
| **Stop keeps queued prompts** | Stop ends the running turn but leaves the queue | `session/cancel` drops queued input with the turn | Stop cancels the turn and the queue | **UPSTREAM** | a cancel mode that keeps queued input |
| **Prompt cache timer** | the time left before the prompt cache expires | turn usage reports cache tokens, not cache expiry | absent | **UPSTREAM** | cache expiry/TTL in the turn usage |
| **Connected Apps** | list, connect and disconnect connectors | no client-visible connector management API | absent | **UPSTREAM** | a DSH connectors API |
| **Vault sign-in prompts** | the phone answers a vault/credential prompt | no vault prompt event on the wire | absent | **UPSTREAM** | vault prompt events plus a reply method |
| **Approval folder / site** | an approval names the folder or website it covers | approval requests carry the tool call, not a normalized folder or site | the approval shows the tool and its input | **UPSTREAM** | folder/site fields in approval requests |
| **Dropped model switch** | a notice when a requested model switch is dropped | no event when a switch is dropped | silent | **UPSTREAM** | a `model_switch.dropped` (or similar) event |
| **Session delete** | remove a session | `workspaceRegistry.deleteSession` since DSH 0.4 (not a Remote; JSONL storage only) | deletes for good; refused while the chat works or while DSH holds its Agent | **PARTIAL** | `session-controller` releasing its Agent on `workspace/session-stop` (0.4.0-rc.1 never does, so a chat used since start fails with `SessionAlreadyOwnedError` after its schedules and jobs were dropped); deletion in the SQLite storage |
| **Move-to-Hermes import** | inject an exported transcript | DSH cannot inject a transcript | honest 400 | **UPSTREAM** | a DSH transcript-import primitive |
| **Spoken replies (TTS)** | `/api/audio/speak` | `ctx.textToSpeech` (DSH 0.3's read-aloud bundle): DeepSeek's two voices | a speech model on one of DSH's OpenAI-compatible providers, or DSH's own voices (Settings → Hermes Facade, `/voice`) | **SUPPORTED** | nothing |
| **Skills disable toggle** | turn a skill off | DSH has no skill-disable primitive | 400 with the reason | **UPSTREAM** | a DSH skill enable/disable API |
| **Memory USER.md / soul** | a user profile and a Profile SOUL.md | DSH has no user-profile file; the SOUL path is absent; only `$DSH_HOME/AGENTS.md` is real | MEMORY.md reads/writes; USER/soul keep 404 | **UPSTREAM** | DSH user-profile and SOUL files (or a documented equivalent) |
| **Fast** | model control | DSH has no fast mode | through dsh-openrouter-plus: the chat's throughput preset on its relay (`fastPreset`); otherwise a key-level refusal that names the plugin | **SUPPORTED** (OpenRouter chats, with the plugin) | a DSH primitive, for other providers |
| **Personality** | model control | DSH has no such config | key-level refusal so the control reverts | **UPSTREAM** | a DSH config primitive for it |
| **YOLO / approvals mode** | a per-chat YOLO switch and a Profile-wide mode | one permission preset per session (`permissionPresets`, `/permission`) and a default for new sessions | both controls show and switch the current chat's preset; the default is left alone because it also governs desktop sessions | **SUPPORTED** (per chat) | Hermex would have to offer the modes per chat for its "All chats in this Profile" heading to be right |
| **`@path` completion** | path completion in the composer | no client-visible complete.path RPC | `complete.path` answers `-32601` | **UPSTREAM** | a DSH path-completion RPC |
| **Usage Messages total** | a message count | no message-count projection | `insights.get` returns `{messages:0}` (labelled approximate) | **UPSTREAM** | a DSH message-count projection |
| **Git pull-request creation** | "create PR" ship flow | no PR/GitHub primitive in DSH; the facade uses the host's `gh` | `ship-info` answers `{ghReady, pr}` from `gh auth status` / `gh pr view`; `create-pr` pushes, then runs `gh pr create --fill` (Hermex sends only `{path}`) | **SUPPORTED** | — (needs `gh` installed and signed in on the host) |
| **Kanban** | boards and cards | no Kanban store/workers | config 404 → clean "unavailable" | **NON-GOAL** | — |
| **Push notifications / Live Activity** | APNs relay | external `hermex-push` relay + APNs | not served | **NON-GOAL** | — |
| **Bot screen / `display.*`** | a host-rendered screen | external `hermex-screen` | not served | **NON-GOAL** | — |
| **Dictation limits** | record/transcribe | STT works, but only canonical 16 kHz mono PCM16 WAV; stock Remote default is 4 MiB/120 s | m4a→WAV via afconvert/ffmpeg; 25 MiB route bound; Remote bound still applies | **LIMIT** | raise/configure the speech Remote default, or stream |

## 3. Details behind the rows people ask about

### 3.1 Session preview is not the session title

Hermex's `preview` is **the first user prompt** flattened to one line and cut at
60 characters; it is used as the fallback title for an untitled row and as local
search text. DSH's wire session summary has no message text, and the real first
prompt lives in the internal `titleInput` projection without a wire view. The
wire `title` is the LLM-generated title, which is a different thing.

The facade consequently leaves `preview` absent. That is safe: Hermex decodes
it lossily and falls back to the title. A bounded facade cache of the durable log
would make it work, but it turns every list refresh into N cold reads and needs
invalidation on rename/archive/fork, so it was deliberately not added. The
durable fix is a DSH first-prompt summary projection.

### 3.2 Chat cost is a client gap, not a host gap

DSH itself reports tokens, not prices. The `dsh-cost-meter` plugin keeps a USD
ledger and powers the Usage screen. The **Legacy** webui path (`done.usage` and
session detail) decodes `estimated_cost`, and the ring popover renders it. The
**Hermes** chat coordinator builds its `ContextWindowSnapshot` with
`estimatedCost: nil` in both `session.usage` and `message.complete`, so adding
the field would be dead. The facade therefore leaves the Hermes chat cost absent
and keeps cost on Usage/Insights.

### 3.3 Goal exists; loop/heartbeat does not

DSH has a real goal domain: a goal has `id`, `revision`, `objective`, `phase`
(`active|paused|blocked|complete`), `activation` (armed/disarmed), rounds and a
blocked reason. `/goal` is a real command and the goal tool is part of the
agent's toolset. The facade exposes the **goal** through the host's own command
(`command.dispatch` -> `commands/execute`) and reads the durable projection
(`session.control.read` -> `session/projections`), so create/edit/pause/resume/
clear and a status snapshot work. Hermex's `done`/`stop` end a goal, so they map
to DSH's `clear`; `wait`/`gate`/`draft`/`unwait` have no DSH equivalent and are
refused rather than becoming objectives.

There is **no loop or heartbeat** primitive. Their keys are absent and
`session.control` stays unavailable, so the phone hides Pause/Resume. Emulating
them with a cron schedule would be a different feature and would lie about the
state the client is asking for. A `/goal done` that needed the goal service's
`complete()` would also be a second goal path; mapping it to `clear` is the
honest parity choice.

### 3.4 Chat mutation needs a transcript primitive

The phone's edit/regenerate/retry/undo/compress/clear controls need to remove or
rewrite transcript rows. DSH has compaction, but that is a model-driven summary,
not an arbitrary user truncation API. Until DSH exposes one, those controls must
append or refuse; do not implement a local shadow transcript, because it would
diverge from the session log the agent reads.

### 3.5 Bots live in the facade

DSH's `agentPresets/*` is read-only and has no writable soul, so the facade keeps
the bots itself (`bots.json` in its state directory) and gives a bot's chat its soul
through one DSH system-prompt section. Tools, skills and MCP servers cannot be set
per bot and report `applied:false`.

Agents reach each other with `message_agent`, the tool Hermex's @mention note
names. DSH has no such tool and `dsh-interconnect` addresses sessions, not bots, so
the facade registers it in DSH (`host.agentTool`) and delivers through the same
draft and prompt path as the phone: one chat per (sender, target) pair, titled
"Messages from @sender", a header naming the call that answers, answers only to a
chat that wrote first, and six messages per chat per ten minutes. The answer
arrives as a new turn in the sender's chat, not as the tool's result. Messaging a
bot on another machine (`@name@connection`) stays a Desktop relay feature.

## 4. Non-goals, restated

Kanban, push/Live Activity, the bot screen (`display.*`), Move-to-Hermes import,
provider quota, dashboard themes,
`config/defaults|schema`, `model/info`, and session stats/prune are outside the
host contract. They are not bugs and should not be half-implemented.

## 5. UI presentation that can look like missing data

A completed Turn folds its work rows in the Web client's default work-details
modes. In **Compact**, **Standard** and **Detailed**, the answer stays visible
and the tool/reasoning/code rows sit behind the Turn control ("Completed in
…"); **Verbose** never folds them. The live "Deep diving for Ns ···"
(`RunningStatus`) is a status indicator, not a substitute for the rows. If a
Turn finished while the screen was away, returning to the session therefore
shows the answer plus the folded Turn, not a lost transcript.

**Workaround:** Settings → General → **Work details** → **Verbose** (or expand
the "Completed in …" row / group header). An explicit in-app choice overrides
a profile's `ui-chat.transcriptView` default, so confirm the row in Settings.

There is one genuine edge defect: when the opening page's 500-message budget
cuts inside the still-running Turn, its `turn/start` is absent, the Turn is
classified as historical, and its rows start collapsed — one live header
("Analyzing the request") plus the clock. The two-line upstream fix is to cut
at the enclosing `turn/start` for the newest Turn (session-controller history)
and to group only a `closed` Turn as historical (Web `ChatGroupSeat`). That is
a DSH fix, not a facade workaround.

## 6. Maintenance

1. When DSH adds a primitive, implement the route/method with tests first.
2. In the same PR, move the row from the "At a glance" table to the supported
   side and link the new test/route.
3. Keep the evidence here until **all four transport surfaces** (REST, WS,
   events, push) agree; a half-wired primitive is worse than an honest gap.
4. If a row becomes `CLIENT`, say so explicitly and link the Hermex change, not
   a facade route.
