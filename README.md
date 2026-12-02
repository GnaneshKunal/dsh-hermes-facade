# dsh facades

Native mobile apps for a local **DeepSeek Harness** (dsh), without forking the
apps. Each facade is a dsh host plugin that makes dsh look like a server some
existing app already speaks, on its own loopback port, exposed to the phone
over Tailscale.

| Package | npm | Makes dsh look like | For |
|---|---|---|---|
| [`packages/hermes`](packages/hermes) | `dsh-hermes-facade` | a hermes-webui server (HTTP + SSE) and a Hermes host (REST + WS JSON-RPC) | the Hermex iOS app |
| `packages/opencode` (in progress) | `dsh-opencode-facade` | an opencode server, V1 contract (HTTP + SSE) | opencode mobile clients |
| [`packages/host`](packages/host) | `dsh-facade-host` | — | the shared dsh side: sessions, prompts, follow streams, approvals, questions, password auth, SSE and request logs |

Install only the facade for the app you use; each pulls in `dsh-facade-host`.

    dsh plugin --profile web add dsh-hermes-facade
    dsh plugin --profile web add dsh-opencode-facade   # once released

Both can run at once. An approval or question goes to whichever facade has a
client watching that session, and otherwise falls through to the dsh web GUI.

## Develop

    npm install          # links the workspace packages; there are no third-party deps
    npm run check        # node --check every module
    npm test             # node --test, per package

To run a checkout inside dsh, link the package directory (an absolute path):

    dsh plugin --profile web add "$PWD/packages/hermes"

## Release

One package per tag: `bash scripts/release.sh <hermes|host|opencode>` publishes
that package and pushes `<dir>-v<version>`. Release `host` before a facade that
needs its new version.

Design notes for the dsh side live in
[`packages/host/docs/dsh-host-integration.md`](packages/host/docs/dsh-host-integration.md).
