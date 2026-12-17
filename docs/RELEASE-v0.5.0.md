# v0.5.0

Spoken replies in Redde, a settings page inside DSH, bots that can message each other, a working
Fast switch, support for the Hermes mobile app, and a security fix for sign-ins.

## Upgrade

```bash
dsh plugin --profile web add dsh-hermes-facade@0.5.0
```

Then restart `dsh web`. Your password and settings carry over.

**If 0.4.0 from npm never started, this fixes it.** Its config named a package that does not
exist, so DSH reported `Cannot find package '@gnanesh/dsh-hermes-facade'` and neither port opened.

**Everyone has to sign in again once.** Every phone, watch and browser is signed out by this
update, because the old way of signing logins was not safe (see Security).

## Security

- **Nothing on disk can sign anyone in any more.** The key that signed every login was stored in
  DSH's state folder, where an agent with file access could read it and make its own login. One
  did. Logins are now random, and only their hashes are stored. The old key files are deleted on
  start.
- **Log out ends the login on the server**, not only on the device.

## What's new since v0.4.0

### Voice

- **Spoken replies.** In Redde, choose Settings → Voice → **Hermes** and replies are read by a
  speech model on a provider you already have in DSH, with its existing key.
- **Settings → Hermes Facade in DSH** picks the provider, model and voice, with a Play button for
  each voice. `/voice` in a chat does the same. DSH 0.3's own read-aloud voices are offered when
  that plugin is on.
- It starts with Qwen-Audio-3.1-TTS Flash on OpenRouter. If your key does not allow that model,
  pick another on the page: it lists the ones your key can use.
- The text of each spoken reply is sent to the provider you choose and billed to that key.

### Bots

- **Bots can message each other.** Mention a bot with @ and the agent can reach it through a new
  `message_agent` tool. A chat may send six messages in ten minutes.
- **A bot's chat starts in its own folder**, `~/.hermes-bots/<bot>`, instead of whichever
  repository was open last. Existing bot chats keep their folder until you use Start Fresh.

### Fast

- **The Fast switch works** with
  [dsh-openrouter-plus](https://github.com/GnaneshKunal/dsh-openrouter-plus) installed. It picks
  the fastest endpoint at the standard price; `fastPreset: fastest` allows any price.
- Discover always offers dsh-openrouter-plus.

### Apps and sign-in

- **The Hermes mobile app connects.** Nous Research's own app can now sign in, list bots and read
  chat history.
- **Redde no longer asks for Hermes 0.22** when you open the Agent's Screen. DSH has no bot
  screen to show, and the app now says so.
- **The first-run password is printed in the terminal.** It was lost before. From a checkout of
  this repository, `npm run set-password` replaces a lost one.
- A bot's chat list shows that bot's chats, not the main profile's.

The full list is in the [changelog](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.5.0/CHANGELOG.md).

## Known limits

- One voice reads for every bot.
- DSH has no way to delete or import a chat, or to rewind one, so an edited prompt is added at
  the end.
- Kanban, push notifications and the live bot screen are not served.

See [the upstream gaps](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.5.0/docs/08-upstream-gaps.md)
for the reasons.
