<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-voice

**Full-duplex voice shell for PA: barge-in ready, delegating tasks to a single main PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Prototype-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-voice.md)

</div>

`pa-voice` adds real-time voice interaction to a Personal Agent: listen and speak concurrently, interrupt at any time, delegate lookups and actions to the main PA behind the scenes, keep chatting while tasks run, and speak results naturally during conversational pauses. The voice model acts only as mouth and ears—persona, memory, and execution all come from the single main PA. See [DESIGN.md](DESIGN.md) (Chinese) for architecture and vendor comparison.

## Workspace Layout

| Package | Path | Description |
| --- | --- | --- |
| `@pa-voice/core` | `packages/core` | State machines, playback epochs, delegation ledger, insertion policy, SQLite transcript archive |
| `@pa-voice/providers` | `packages/providers` | Mock vendor (`fake`) and Doubao `seeduplex` protocol skeleton |
| `@pa-voice/transport-ws` | `packages/transport-ws` | WebSocket audio transport and static web server |
| `web` | `packages/web` | Zero-framework AudioWorklet web client (with `?demo=1` test tone mode) |
| `@pa-voice/dsh` | `packages/dsh` | DSH `0.2.2-rc.5` Cordis plugin and `paAgentmsg` / main-session delegators |

## Current Status & Honest Caveats

- **End-to-end flow has only been verified with the mock vendor (`fake`)**: web UI, audio transport, barge-in, delegation, result insertion, cancellation, reconnect, archiving, and DSH plugin are wired up and passing under mocks.
- **Only a protocol skeleton exists for a live vendor (Doubao Seeduplex 3.0)**: implemented from official protocol docs and tested only against forged events — **never tested against the live API, and no paid vendor accounts or API calls have been invoked**. Adapters for `Qwen3.8-Omni-Flash-Realtime` and `GPT-Live-1.1` are not implemented yet (protocol mapping tables only in [DESIGN.md](DESIGN.md)).
- **Not yet usable for live voice conversations**: requires selecting a vendor, provisioning credentials, and running a live device/API trial.
- **Self-hosting note**: surveyed open full-duplex models (Moshi, PersonaPlex, FLM-Audio, MiniCPM-o 4.5, Fun-Audio-Chat) require ≥20 GB VRAM or NVIDIA GPUs and lack delegation support, making self-hosting unsuitable on the target RX 7800 XT (16 GB AMD).

## Try Locally (Mock Vendor, Zero Cost)

```bash
npm install --ignore-scripts && npm run demo
```

Open the printed URL, insert `/?demo=1` before `#token` (uses a built-in test tone instead of a microphone), and click Start. The mock vendor cannot understand real speech, so type text to exercise the flow:

| Typed Input | Observed Behavior |
| --- | --- |
| `帮我查周四的航班` | Immediately replies "好，我去看看", shows a task card on the right, speaks the result ~2+ seconds later |
| (then) `你好` | Continues chatting while the task runs |
| `改成周五` | Amends the same task; stale result is discarded |
| `算了` / click Cancel on card | Cancels task; result will not be spoken |
| Click Stop / press `Esc` | Stops audio immediately while background task continues |
| Refresh page and click Start | Resumes the same call; unspoken results are delivered once |

- Pass `npm run demo -- --shape=tool` to switch the mock vendor to a turn-based + function-calling shape.
- `PORT` and `PA_DATA_DIR` override the listen port and data directory.

## DSH Integration

Add [packages/dsh/cordis.patch.yml](packages/dsh/cordis.patch.yml) to your DSH profile. Configuration options:

| Option | Default | Meaning |
| --- | --- | --- |
| `provider` | `fake` | `fake` or `seeduplex` |
| `host` / `port` | `127.0.0.1` / `8787` | Listen address for web UI and audio WebSocket |
| `dataDir` | `pa-voice` under `$PA_DATA_DIR` (`$DSH_HOME`, then `~/.dsh`) | Transcript archive, token, and URL file |
| `mainSessionId` | `pa-main` | Main PA session ID |
| `personaFile` | None | Persona text file (should share the same file as the main PA) |
| `situation` / `capabilities` | None | Current context & main PA capabilities (helps the voice model decide when to delegate) |
| `requireToken` | `true` | Require auth token for web connections |
| `timing` | See [packages/core/src/config.ts](packages/core/src/config.ts) | Gap thresholds, late-result threshold, etc. |

Vendor credentials must be placed manually in `<dataDir>/config.json` (`0600` permissions), never committed or logged:

```json
{ "seeduplex": { "apiKey": "…" } }
```

- After startup, the tokenized URL is written to `<dataDir>/url.txt`.
- Browsers require a secure context for microphone access: on macOS forward via `ssh -L 8787:127.0.0.1:8787 <host>` and open `http://localhost:8787`; mobile requires HTTPS (see Pending Decisions).
- When `pa-agentmsg` is present, delegation uses `userMessage` and results arrive via `deliver`; otherwise delegation falls back directly to the DSH main session.

## Capabilities

- **Barge-in**: Native full-duplex vendors duck volume first—backchannels like "嗯" or "对对对" do not stop playback, while real interruptions halt it. Turn-based vendors stop on speech onset. Local audio and epoch flush before signaling the vendor so stale frames never leak through.
- **Delegation**: Unlimited concurrent tasks, one card per task; amendments, cancellations, and follow-up questions stay bound to the same task.
- **Result insertion**: Waits until both user and PA finish speaking plus a short silence; speaks one result at a time; adds a natural transition after long delays; replays once if interrupted before 60% playback (≥60% counts as heard); deduplicates repeated results.
- **Proactive speech**: Reminders and external notifications can speak into an active call; `delivered: true` is returned only once the user actually hears it, otherwise `pa-agentmsg` falls back to another channel.
- **Reconnect & handoff**: Web clients can resume within 30 s; vendor disconnects auto-reconnect with backoff; PA restarts re-queue unspoken results without re-running tasks. Another device with a resume token can take over the call (a dedicated "Transfer to phone" button is not yet implemented in the web UI).
- **Continuity**. At hangup the same Pipeline voice branch summarizes final user input and replies with complete playback receipts. Agent Message silently appends just that summary once per call. Transcripts stay on the voice side even if summarization fails. Partial or estimated playback stays local. WebRTC receipts come from the bridge queue and cannot verify playback on the phone. By default the archive stores text, tasks, and receipts only.

## Test Results

| Suite | Result | Notes |
| --- | --- | --- |
| Local repo tests (macOS) | **86 / 86**, `tsc` passes | Full output: [reports/test-local.txt](reports/test-local.txt) |
| Remote repo tests (`/data/pa-work/pa-voice/repo`, Node 25.8.1) | **86 / 86**, `tsc` passes | — |
| Hidden acceptance (local, unseen by Codex) | **82 / 82** | Identical across 2 final runs; log: [reports/test-hidden.txt](reports/test-hidden.txt) |
| Built-in browser + mock vendor | Passed | See breakdown & caveats below |

- Codex's sandbox blocked listening on localhost ports (skipping 7 cases when it ran); the counts above were re-run outside the sandbox.
- Two bugs in the hidden acceptance tests themselves (exceeding transport frame limits and omitting send wait before silence) were fixed without relaxing tested behavior.

| Requirement | Hidden Acceptance IDs | Browser Verification |
| --- | --- | --- |
| Immediate stop on barge-in | `01 04 N2 N3 N5 T2` | Subtitles truncated within 14 ms (mock barge-in to caption update; excludes live ASR latency) |
| Continue chatting during delegation | `09 I1` | ✓ |
| Late result insertion | `10 11 12 N6 I3` | ✓ |
| Cancellation | `16 17 18 19 M6` | ✓ |
| Reconnect recovery | `15 24–29 I7` | Auto-recovers on vendor drop; page refresh resumes call |
| Concurrent tasks | `13 44 M7` | 3 concurrent tasks, 1 cancelled, other 2 spoken once each |
| Duplicate result suppression | `14 21 30 I1 I5` | ✓ |
| Backchannel without barge-in | `03 N1 N4` | ✓ |
| Live `pa-agentmsg` core integration | `I1–I7` | Not run yet |

## Known Limitations & Untested Areas

### Known Limitations

1. Only a skeleton exists for one live vendor (Doubao Seeduplex); Qwen and GPT-Live adapters are not written (mapping tables only).
2. When the main PA answers two voice requests in a **single turn**, `pa-agentmsg` can only tag the reply with the last `inReplyTo`: both answers are spoken, but the earlier task card remains stuck in "running" (identified via code inspection; interface proposal below).
3. If the main PA emits multiple segments in one turn, each segment is spoken. Delegation prompts instruct it to "give results directly", which is untested against live models.
4. Without `pa-agentmsg`, cancellation only suppresses speaking the result without stopping the main PA turn; unspoken results fall back to the main session rather than pushing to mobile.
5. Verbatim-speak vendors (Doubao) read injected text aloud as-is (converted to spoken phrasing beforehand) rather than paraphrasing.
6. Single user, one active call at a time.
7. Web UI lacks a "Transfer to phone" button and incoming calls (PA calling the user).

### Untested Areas

- Any live voice model: Chinese quality, real latency, barge-in feel, chatting during function calls, and silent context injection mid-call (undocumented in Doubao docs).
- Whether Doubao 3.0 is generally available to personal accounts (reported invite-only in 2026-06, docs updated 2026-11-12) and whether listed pricing applies to 3.0.
- Acoustic echo cancellation with a real microphone and speakers (tested with test tone); real mobile browsers (tested only at mobile viewport size).
- Loading inside a full DSH process (tested with real Cordis context; DSH main-session delegation tested only against a fake agent).
- Long calls (10+ minutes) and poor network conditions.

## Pending Decisions & Live Trial Estimates

### Required User Actions

1. Decide the open questions below.
2. Once trial spend is approved: enable the chosen vendor account and write the API key into `config.json`.
3. Test once on headphones and once on speakerphone to evaluate barge-in and insertion timing.

### Pending Decisions

| Question | Recommendation |
| --- | --- |
| First vendor to test | **Doubao Seeduplex** (native full-duplex, strong Chinese, direct CN access, skeleton ready). Fallback if unavailable or too costly: **Qwen-Omni-Flash** (cheap, account ready, turn-based, requires writing adapter) |
| Approve trial budget below | Approve, capped at **20 RMB** |
| Client form factor | Web first; Mac menu bar or iOS app later if useful (transport swap only) |
| Mobile connectivity | Tailscale Serve for HTTPS |
| Persona source | Export the same persona text from `pa-mem` via `personaFile` |
| Transcript retention | Keep indefinitely (text only) |
| Use GPT-Live as benchmark | Skip for now (officially unsupported in Mainland China & Hong Kong) |

### Estimated Live Trial Usage & Cost (Unrun, Pending Approval)

| Step | Usage | Est. Cost |
| --- | --- | --- |
| Doubao: connectivity, voice, function calling, barge-in, silent context | 5 × 2 min | ~3 RMB |
| Doubao: end-to-end session (2 tasks, barge-in, reconnect) | 20 min | ~6 RMB |
| (Optional) Qwen: equivalent 30 min trial | Within free tier; ~1–3 RMB at list price | 0–3 RMB |
| (Optional) GPT-Live: 30 min | $0.05/min | ~$1.50 |

> Doubao estimate assumes 80 RMB / 1M audio input tokens and 300 RMB / 1M audio output tokens, with PA speaking 40% of the time and no history cache discount; verify actual rates in the vendor console. Main PA LLM costs are separate (~10+ turns).

## Proposed Interface Changes

<details>
<summary>Interface proposals for pa-agentmsg and chat channels</summary>

**Section 5 (`pa-agentmsg`)** — the first three are already implemented and should be documented in `parallel-build.md`:

1. `UserDelivery.inReplyTo` and `UserMessage.cancels`.
2. Multiple `UserRecipient` entries with `id` and `priority`; `deliver` allowed to block for tens of seconds.
3. `urgent: true` on main PA replies means "deliver now", not "interrupt current speech"; add `interrupt?: boolean`, or specify that channels schedule timing themselves (already handled this way in `pa-voice`).
4. **New**: When one turn answers multiple owner messages, add `answers?: string[]` alongside `inReplyTo` so the channel can close each task card.
5. **New**: Mark the last segment of a turn (`final?: boolean`) so the channel can treat only the final segment as the spoken result.

**Section 6 (Chat channels)**: `pa-voice` is not a chat channel, but channels like Feishu could include a "Continue by voice" link button pointing to `paVoice.url`.

</details>

## Documentation & License

- Design & vendor research: [DESIGN.md](DESIGN.md) (Chinese)
- License: MIT ([LICENSE](LICENSE))
