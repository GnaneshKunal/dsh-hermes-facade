# v0.6.0

Catches up with Hermex 2.6 and DSH 0.4: side questions, subagents, deleting chats, and large
videos. It also fixes search and branching, which DSH 0.4 broke.

## Upgrade

```bash
dsh plugin --profile web add dsh-hermes-facade@0.6.0
```

Then restart `dsh web`. Your password, settings and sign-ins carry over from 0.5. Coming from
0.4.0 or older, read the [0.5.0 notes](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.6.0/docs/RELEASE-v0.5.0.md)
too: that update signs everyone out once.

## New

- **Side questions with `/btw`.** Ask something about a chat without adding to it, even while it
  is working. A side question can only read files and search, whatever access the chat has.
- **Subagents.** See the ones a chat has working and their latest output, send one a message, or
  stop it.
- **Delete a chat.** This is permanent.
- **What fills the context.** Tap the context ring in a chat's settings.
- **Large videos play, skip and save**, including files over 64 MiB.
- **A tool row shows the image it read.**

`/btw` and deleting need DSH 0.4. All but deleting are on the Hermes listener (port 9121).

## Fixed

- **Search finds message text again on DSH 0.4.** It matched only titles and ids.
- **Branching from a message keeps the chat up to that message**, not up to the latest turn.
- **Your last message no longer appears twice** when a subagent reports back.

## Known limits

- A chat you have used, or asked a side question in, cannot be deleted until DSH restarts,
  because DSH 0.4 keeps it open. Hermex words this as "open in another app".
- DSH's SQLite session storage cannot delete chats.
- Screenshots and other images DSH keeps only as attachments do not show in tool rows yet.
- `/background` is not supported.

The full list is in the [changelog](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.6.0/CHANGELOG.md).
