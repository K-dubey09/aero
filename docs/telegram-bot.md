# The AERO Telegram bot

AERO is AeroGuard's air copilot on Telegram — a full assistant, not a
notification feed. It answers questions in English, Hindi (Devanagari) and
Hinglish, resolves "here" to your home location, manages alert thresholds and
shares one profile with the web app. Since v4.1 it is **agentic**: plain-language
questions can fetch live data for any Indian place, compare cities, read family
profiles and actually change your settings — the same tool loop that powers the
web chat (`src/lib/agent.ts`). Since v4.2 **you choose the brain and the
permissions** — per chat, synced with the web app.

## Connect a chat

**From the web app (recommended):** bell icon → **Telegram assistant** → the
dialog generates a one-time code → send `/link <CODE>` (or follow the dialog)
to the bot. The chat binds to your account: home location, alert threshold and
alert state sync **both ways** from then on — change them here or in the app,
they stay in step.

**Standalone (no account):** just send `/start`. The chat gets its own AeroGuard
identity with sensible defaults (alerts off, threshold 200); you can link it to
a web account later with a fresh code.

## Commands

| Command | What it does |
|---|---|
| `/aqi [place]` | Live CPCB AQI now — "aqi in Crossing Republik" |
| `/forecast [place]` | Next 6–24 hours |
| `/alerts on\|off` | Threshold + predictive alerts to this chat |
| `/threshold <number>` | Your AQI limit (default 200) |
| `/location <place>` | Set this chat's home location |
| `/digest` | Your weekly air report now |
| `/settings` | **Full control card** — brain mode, tools, alerts, home |
| `/mode auto\|gemini\|nlp` | **Pick the answering brain** (see below) |
| `/tools on\|off` | **Allow/deny the agent live fetches + settings writes** |
| `/reset` | **Forget this conversation's memory** (settings stay) |
| `/help` | The full menu |

Plain language works too — "kya mask pehnu?", "bacche bahar khel sakte hain?",
"how is Noida today?" — English, Hindi and Hinglish are all understood, and the
reply comes back in the register you used. **Settings work in plain language
too** (see the NLP tool bridge below): "set my alert limit to 150", "alerts
off", "nlp mode karo", "set my home to Noida Sector 62", "reset our chat".

## The control plane: choose your brain

`/settings` shows everything at once. `/mode` switches the brain per chat
(stored in Turso `agent:settings:telegram:<chatId>`, mirrored by the web chat's
settings row — change it anywhere, it syncs):

| Mode | What answers |
|---|---|
| **auto** (default) | The Gemini agent (tool-using) while quota/providers are healthy; AERO Lite (NLP) takes over instantly on any dip |
| **gemini** | ALWAYS the AI agent — live fetches and settings writes included |
| **nlp** | ALWAYS the offline NLP engine — zero quota, instant, still executes agent tools deterministically |

`/tools on\|off` is the second switch: with tools OFF the agent answers
conversation-only — no live fetches, no writes — while app features (`/aqi`,
`/threshold`, `/alerts`) keep working exactly as before.

## Hybrid routing under your control

Every free-text update is routed by `routeTelegram()` (pure, unit-pinned),
with your mode and tools choice applied first:

- **mode=nlp** → everything stays on the quota-free fast-path.
- **mode=gemini** → everything goes to the agent.
- **auto** → the classic hybrid:
  - **Fast-path** (<200 ms, zero model quota): greetings, bare/here AQI asks,
    mask / definition / plants / family / commute / WHO / scale / weather /
    school / pregnancy / sources advice — answered by the deterministic NLP
    engine grounded in the live snapshot, with the AI layer used
    opportunistically exactly as before.
  - **Agent** (Gemini function-calling loop, bounded to 4 tool rounds and a
    24 s wall-clock budget): comparisons ("Delhi vs Mumbai"), predictive asks
    ("will AQI cross 300 tonight?"), multi-place and future-oriented questions,
    open-ended phrasing longer than 200 characters, and **settings changes**
    ("set my alert limit to 150", "alerts off", "change my location to Noida").
    The agent fetches what it needs via `get_air_snapshot` / `compare_places`,
    reads profiles via `family_profiles`, and applies writes via
    `set_alert_threshold` / `set_alerts_enabled` / `set_home_location` — the
    SAME rows the web app edits, so both surfaces stay in step.
- **tools=off** → write-action and fetch-heavy asks stay on the fast-path,
  where the NLP engine honestly explains the limit instead of a tool-less
  agent guessing.
- **Memory**: the last 8 turns per chat are persisted in the database
  (`agent:mem:telegram:<chatId>`), so follow-ups survive serverless recycles —
  and `/reset` clears them on demand (alert settings are untouched).
- **Degradation**: if the provider is down or the agent hits its budget, the
  message falls through to the exact legacy pipeline that shipped before the
  agent — the bot degrades honestly, it never dies. Write tools clamp the
  threshold to 30–480, require a resolvable place, and refuse guests with an
  explanation instead of silently doing nothing.

## The NLP tool bridge: agentic with zero quota

When the brain is AERO Lite (nlp mode, quota dry, provider down), unambiguous
settings requests still EXECUTE — no model involved. `nlpToolPlan()`
(`src/lib/nlp-chat.ts`) maps free text to the same agent tools the Gemini loop
uses, `executeToolCall()` runs them, and `nlpToolConfirm()` answers from the
REAL tool result (success, honest refusal, or a "could not save" note when the
database blinked):

- "set my alert limit to 150" / "threshold 200 kar do" → `set_alert_threshold`
- "alerts off" / "notifications chalu karo" → `set_alerts_enabled`
- "set my home to Noida Sector 62" / "location Delhi kar do" → `set_home_location`
- "switch to gemini" / "nlp mode karo" / "hybrid mode" → `set_brain_mode`
- "tools off" / "enable agent access" → `set_tools_enabled`
- "reset our chat" / "forget everything" → `reset_memory`

Anything fuzzy never guesses a write — it falls through to the 30+-intent
NLP engine (AQI, masks, family, asthma, pregnancy, school days, weather
effects, pollution sources, WHO guidelines, AQI scale, pollutant chemistry,
alert-settings introspection, engine introspection…), grounded in your live
snapshot.

## Honesty rules

Every failure is explicit and actionable, never a fake data error:

- No home location → "send /location \<your area\>" (EN and Hinglish variants)
- Upstream hiccup → "ask again in a minute" with the reason named
- Bot not configured on the server → the webhook says so instead of guessing

The NLP suite (`tests/unit/nlp-chat.test.ts`) pins the exact regressions that
motivated this: bare "Aqi" and English "What's the aqi here" always answer.

## Alerting engine

The scheduler (`/api/cron/tick`, plus the Vercel crons) runs the alert pass per
connected chat:

1. **Threshold breach** — AQI crosses your limit → immediate message.
2. **Predictive warning** — the trend says your limit will be crossed within
   ~2 hours → early heads-up ("2 ghante mein aapki limit cross hogi" energy,
   in your language register).
3. **Sunday weekly report** — average, worst and cleanest day, the week ahead.

Alert state and threshold live in the same database row the web app edits, so
"alerts off" in Telegram is instant on the web side too.

## Security

- The webhook validates Telegram's `X-Telegram-Bot-Api-Secret-Token` header
  against `TELEGRAM_WEBHOOK_SECRET` (resolved from env or the deployment's
  stored settings); unknown callers get 401 before any processing.
- The webhook is **self-registering**: its GET re-asserts the registration with
  Telegram once per day, so a redeploy never silently drops the bot.
- Every update is deduplicated; processing never throws at Telegram (no
  retry storms).
- The bot token never leaves the server. Local development runs with
  `TELEGRAM_DRY_RUN=1` — replies are logged (`[telegram:dry-run] → chat …`)
  while the entire pipeline (Turso writes, geocoding, CPCB engine) runs for
  real, which is exactly how the README's Telegram screenshot was produced.

## Local testing without a bot token

```bash
TELEGRAM_DRY_RUN=1 npm start   # replies logged instead of sent
curl -X POST http://localhost:3000/api/telegram/webhook \
  -H 'Content-Type: application/json' \
  -H "x-telegram-bot-api-secret-token: <your TELEGRAM_WEBHOOK_SECRET>" \
  -d '{"message":{"chat":{"id":424242},"from":{"first_name":"Karan"},"text":"Aqi"}}'
```
