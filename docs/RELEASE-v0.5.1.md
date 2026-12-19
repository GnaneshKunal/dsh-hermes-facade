# v0.5.1

A fix for attaching images.

## Upgrade

```bash
dsh plugin --profile web add dsh-hermes-facade@0.5.1
```

Then restart `dsh web`. Your password, settings and sign-ins carry over from 0.5.0. Coming from
0.4.0 or older, read the [0.5.0 notes](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.5.1/docs/RELEASE-v0.5.0.md)
too: that update signs everyone out once.

## Fixed

- **Attaching an image no longer fails with "method not found".** This affected apps that send the
  image over the chat connection, as Hermes's own clients do. The image goes with your next message
  in that chat, and removing it before you send works too.
- If a message is refused, its image stays attached for the next try.

## Known limits

- Images can be PNG, JPEG, WebP or GIF, up to 25 MiB. HEIC is refused.
- Restarting DSH between attaching an image and sending it loses the image. Attach it again.

The full list is in the [changelog](https://github.com/GnaneshKunal/dsh-hermes-facade/blob/v0.5.1/CHANGELOG.md).
