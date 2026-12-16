# v0.4.0

Approvals that stay in step with DSH, real permission modes, bots, Discover with plugin
install, support for the Redde app, and a catch-up with Hermex 2.5.

## Upgrade

```bash
dsh plugin --profile web add dsh-hermes-facade@0.4.0
```

Then restart `dsh web`. Passwords and settings carry over.

**Two things behave differently:**

- **A client hears only the chats it has used.** Until now every connected client received
  every chat's events. Approval and question cards still reach every client. Set
  `eventScope: all` in the plugin's config row to get the old behaviour back.
- **The phone can install plugins.** Anyone signed in on the phone can install a DSH plugin,
  and a plugin runs its code on the host with your user's rights. Treat the phone's password
  accordingly.

## What's new since v0.3.0

Everything here is on the Hermes listener (`:9121`).

### Approvals and permissions

- **Approval cards follow the host.** A card answered or cancelled elsewhere now leaves the
  phone and the chat carries on, instead of showing "waiting" for up to ten minutes.
- **Reopening a running new chat** keeps its card, its live reply and its Stop button.
- **The real permission mode.** The phone shows the mode a chat runs under, and Manual, Smart
  and YOLO switch it for that chat only. Smart needs Auto review enabled in DSH.
- **`interactionTimeoutMs`** sets how long an unanswered card waits for the phone. The default
  is ten minutes; `0` keeps it until it is answered or its turn ends.

### Plugins

- **Discover** lists the plugins of the indexes configured in DSH. It needs DSH's plugin
  market bundle.
- **Install, replace and remove** from the phone, from Discover, a GitHub repository or a
  scoped npm package. DSH undoes a Discover install that delivers another package or version.
  Packages that want to run install scripts have to be installed in DSH.

### Bots and Redde

- **Bots** can be created, configured and chatted with from Redde and Hermex, each with its own
  soul, model and avatar. Tools, skills and MCP servers cannot be set per bot.
- **Redde works**: chat, transcripts, projects, the default model, slash commands, questions
  answered from a notification, and DSH's built-in MCP servers.

### Hermex 2.5

- A turn started in the DSH web UI, the CLI or on another phone streams into the open chat.
- Stop a running Task, and create a pull request from the Git menu (needs `gh` signed in).
- `/compress`, and a "Compacting context" notice while a long chat compacts.
- Tasks, Skills and projects refresh on their own.
- The model picker works on DSH 0.3 again.

The full list is in the [changelog](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.4.0/CHANGELOG.md).

## Known limits

- DSH has no way to delete or import a chat, or to rewind one, so an edited prompt is added at
  the end.
- Stop also drops queued prompts.
- Kanban, push notifications and the live bot screen are not served.

See [the upstream gaps](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.4.0/docs/08-upstream-gaps.md)
for the reasons.
