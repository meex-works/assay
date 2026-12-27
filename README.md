<p align="center">
  <a href="https://assayoffice.xyz"><img src=".github/assets/banner.png" alt="assay: evidence for the trenches. Every pump.fun launch, checked thirty seconds in; the pure ones were posted to Assay Office on Telegram until 27 December 2026, watched, and edited if that changed. No prices, ever." width="100%"></a>
</p>

<p align="center">
  <a href="#how-it-works"><img src="https://img.shields.io/badge/status-silent_run-D9A441?labelColor=1A1D22" alt="Status: the silent run"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-D9A441?labelColor=1A1D22" alt="MIT license"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-22.18%2B-D9A441?labelColor=1A1D22" alt="Node.js 22.18 or newer"></a>
  <a href="docs/verified.md"><img src="https://img.shields.io/badge/verified-on_mainnet-D9A441?labelColor=1A1D22" alt="Claims verified on mainnet"></a>
  <a href="https://assayoffice.xyz"><img src="https://img.shields.io/badge/live-assayoffice.xyz-D9A441?labelColor=1A1D22" alt="Live at assayoffice.xyz"></a>
  <a href="https://t.me/assayoffice"><img src="https://img.shields.io/badge/@assayoffice-1A1D22?logo=telegram&logoColor=white" alt="Assay Office on Telegram"></a>
</p>

<p align="center">
  <a href="https://assayoffice.xyz"><b>assayoffice.xyz</b></a> ·
  <a href="https://assayoffice.xyz/how"><b>How it works</b></a> ·
  <a href="https://assayoffice.xyz/overlay"><b>pump.fun overlay</b></a> ·
  <a href="docs/tutorials/"><b>Tutorials</b></a> ·
  <a href="https://t.me/assayoffice"><b>Assay Office on Telegram</b></a>
</p>

# assay

assay is curation for pump.fun coins, built on evidence instead of calls. It reads every launch from the chain, checks
each one thirty seconds in, and posts the ones whose structure is honest (a small dev buy the dev still holds, no
bundle, no known bad wallets among the first buyers, an original identity) and still is at one minute to
[Assay Office](https://t.me/assayoffice) on Telegram (until 27 December 2026; the channel stays up). Each post is watched until about fifteen minutes after launch and edited in place the moment that stops being true. It never shows
a price. The same verdicts are on [assayoffice.xyz](https://assayoffice.xyz), in an overlay on pump.fun itself, and in a
read-only JSON API that scripts and agents can call. It's for traders who'd rather read evidence than a call, and for
anyone who wants to run their own instance with their own keys.

> [!NOTE]
> **What's running and what's designed.** The [silent run](#how-it-works) (both feeds, the pure checklist, posting to
> [Assay Office](https://t.me/assayoffice), the 15-minute watch, the [live site](https://assayoffice.xyz) and its JSON)
> started on 4 November 2026 and is running. The [pump.fun overlay](#the-pumpfun-overlay) is built: a userscript, and the
> same code as a browser extension. Everything under [The full design](#the-full-design) (the event bus, layers L1–L4,
> lenses, the agent API, the launch kit) is a written design that isn't built yet. Each section says which it is.

| Folder | What's in it |
|---|---|
| [`src/`](src/) | The silent run: both feeds, the decoder, the pure checklist, the watch, the Telegram poster, the read-only API, the report and the doctor |
| [`config/`](config/) | [`assay.yaml`](config/assay.yaml) (every switch), [`lenses/pure.yaml`](config/lenses/pure.yaml) (the checklist's thresholds), [`weights.yaml`](config/weights.yaml) (the full design's weights) |
| [`web/`](web/) | [assayoffice.xyz](https://assayoffice.xyz): the static site and the code that serves it |
| [`overlay/`](overlay/) · [`extension/`](extension/) | The pump.fun overlay as a userscript, and the same code built as a browser extension |
| [`docs/`](docs/) | Seven [tutorials](docs/tutorials/), the full design, and [`verified.md`](docs/verified.md): every claim about pump.fun checked on mainnet |
| [`research/`](research/) | The scripts behind `verified.md` and the stream measurements |
| [`deploy/`](deploy/) | systemd units for running it on a Linux server |
| [`schema/`](schema/) · [`examples/`](examples/) | The full design's report format, with a fictional example |

## Quick start

You need **Node.js 22.18 or newer** (it runs the TypeScript directly, no build step), **git**, and keys for three
things: a **Yellowstone gRPC** stream (every pump.fun transaction; this is the paid part), a **Solana websocket** (a free
Helius account works) and a **Solana RPC** for funding lookups. One Alchemy key can serve as both the gRPC token and the
RPC. Everything below runs in **dry mode**: it watches pump.fun live and prints what it would post, without posting
anything.

```sh
git clone https://github.com/meex-works/assay.git
cd assay
npm install                 # dependencies
npm run idl                 # pump.fun's program interface, pinned
cp .env.example .env        # then put your keys in .env (Tutorial 2)
npm run doctor -- --dry     # checks every key and provider; prints the fix for each problem
npm run silent -- --dry     # watches pump.fun, prints each pure launch instead of posting it
```

On a fresh clone, before the keys are in, the doctor says exactly what's missing:

```
assay doctor · config config/assay.yaml

  ✓ Node.js · 24.7.0
  ✓ pump.fun IDL · idl/pump.json
  ✓ database folder writable · …/assay/data

keys (from .env or the Keychain)
  ✗ missing: Yellowstone gRPC token (feeds.grpc)
      fix: add to .env → GRPC_TOKEN=... for your gRPC provider (Alchemy uses your API key as the token)
  ✗ missing: Solana websocket (feeds.websocket)
      fix: add to .env → WEBSOCKET_URL=wss://... or HELIUS_API_KEY=... (a free Helius account works)
  ✗ missing: Solana RPC (funding lookups, quote-coin names)
      fix: add to .env → RPC_URL=https://... (any Solana RPC), or ALCHEMY_API_KEY=... (an Alchemy app with Solana enabled)
  · Telegram bot token (post.telegram) · skipped (a dry run)
  · shared key between the front end and the API · skipped (pass --api to check it)

providers (live)
  · RPC · skipped (no key)
  · gRPC · skipped (no key)
  · websocket · skipped (no key)

Telegram
  · Telegram · skipped (--dry)

3 problems to fix.
```

With the keys in, every `✗` turns into a `✓` with the provider's live answer, and the dry run starts like this:

```
assay silent run · config config/assay.yaml · DRY (printing posts)
  feeds: grpc on, websocket on · funding on · metadata on · watch on · control 20%
  checks off: none · min_age 30s · watch 15m
```

After that it prints a status line once a minute (launches seen by each feed, coins judged, dead, pure) and a
`[dry post]` for each pure launch, in exactly the text the channel posts. Pure launches are rare, so give it time.
Ctrl+C stops it; everything it saw stays in `data/assay.db`, and the next run picks up where it left off. In another
terminal, `npm run report -- --posts` summarises the run so far.

New to this? **[Tutorial 1: your first dry run](docs/tutorials/01-quickstart.md)** explains every step.

### No keys: read the evidence

The verdicts are public. This needs nothing but `curl` and `jq`:

```sh
curl -s https://assayoffice.xyz/api/coin/C3PKyYD4pr7f9XaN9C8f4tmrUNeZ9j6eh5M5g3TEpump \
  | jq '{coin: .launch.symbol, pure: .check.pure,
         checklist: [.check.checks[].fact], timeline: [.timeline[].text]}'
```

```json
{
  "coin": "CHIMGUEST",
  "pure": true,
  "checklist": [
    "No dev buy.",
    "No bundle among the first buyers.",
    "No known bundler or disperser wallets among the first buyers.",
    "No other launch by this creator in assay's record.",
    "No earlier coin with this image, metadata, or name and ticker."
  ],
  "timeline": [
    "Still pure at 5:00.",
    "Still pure at 15:00. No longer watched.",
    "Watch ended. 21 independent buyers since launch."
  ]
}
```

That's the coin in the left-hand post [below](#what-you-see), as the API answered on 7 December 2026 (UTC).
[The JSON API](#the-json-api) lists every endpoint.

## How it works

*This is what runs today.*

```mermaid
flowchart LR
  PF(["pump.fun<br/>program"])
  PF -- "every successful transaction<br/>(Yellowstone gRPC)" --> G["feeds.grpc"]
  PF -- "launches only<br/>(websocket)" --> W["feeds.websocket"]
  G --> D["decode<br/>launches + trades"]
  W --> D
  D --> C["coin state<br/>positions · early buyers"]
  C -- "at 0:30" --> A{"alive?<br/>3+ outside buyers,<br/>over $2.75K"}
  A -- "yes" --> J{"pure<br/>checklist"}
  F["funding lookups<br/>(RPC)"] -.-> J
  M["metadata · image · links"] -.-> J
  J -- "pure + alive,<br/>still pure at 1:00" --> P["post to Telegram<br/>with feedback buttons"]
  J -- "1 in 5 held back" --> H["comparison set<br/>(watched, not posted)"]
  P --> WA["watch for 15 min"]
  H --> WA
  WA -- "purity breaks<br/>or the coin dies" --> E["edit the post<br/>+ thread the event"]
  A -- "no: dead" --> DB
  D --> DB[("SQLite<br/>data/assay.db")]
  J --> DB
  WA --> DB
  DB --> API["src/api.ts"] --> SITE["assayoffice.xyz"]
  DB --> R["npm run report"]
```

1. **Two feeds see every launch.** A Yellowstone gRPC stream carries every successful pump.fun transaction (launches
   and trades). A websocket carries launches only, as an independent second source; a launch only one of them saw
   within 30 seconds is logged as a gap. In the [4 November check](docs/verified.md), gRPC saw all 22 launches in the
   sample first, by a median of 167 ms.
2. **Each transaction is decoded** into launches and trades. pump.fun emits its events as inner instructions and in the
   logs; assay reads the inner instructions first, because logs get truncated on 0.3% of trades
   ([verified](docs/verified.md)).
3. **Each coin's first minutes are tracked in memory:** every wallet's net position, who bought in the first minute,
   and (once a coin has three outside buyers) where each early buyer's SOL came from.
4. **At 0:30, dead coins stop.** Fewer than three outside buyers, or a market cap under $2.75K (the bonding curve's
   floor), and the coin is recorded as dead and checked no further.
5. **The rest get the pure checklist** ([details](docs/pure.md)): a dev buy of 5% or less, not half sold, no
   bundle among the first buyers, no early buyers funded by a known disperser, not a serial creator, an original image,
   metadata and name, a linked Telegram that exists, and a holder-rewards setting that matches what the description
   promises. pump.fun's own mayhem agent is known by address and never counts against a coin.
6. **Pure coins with at least ten independent buyers are posted at 1:00 (later when the feed runs behind), if they still
   are.** From the verdict they're watched as below, and 30 seconds later the checklist runs again; a coin that breaks in between isn't posted and isn't in the
   comparison set. Posts carry no market details. About one in five (picked by a hash of the mint) is the comparison
   set instead: watched the same way, never posted. At most 30 posts go out an hour.
7. **The watch runs for 15 minutes.** Every trade is checked. A late bundle, or the dev selling half their buy or more,
   breaks purity: the post is edited in place to say when and why, and the event goes into the coin's comment thread.
   A bundle selling and a move that isn't demand go into the thread too. A coin whose market cap falls under $2.75K is
   edited to say it's dead, and its watch ends.
8. **Everything is written to SQLite** for the week's analysis, and served read-only to the
   [live site](https://assayoffice.xyz).

### One coin's life

```mermaid
sequenceDiagram
  autonumber
  participant Chain as pump.fun
  participant A as assay
  participant TG as Assay Office
  participant G as Discussion group
  Chain->>A: create transaction (0:00)
  A->>A: decode, track positions, look up early buyers' funding
  Note over A: 0:30 · alive? then the pure checklist
  Note over A: 1:00 · still pure? (watched since 0:30, checked again)
  A->>TG: post (no prices) + "Disagree? Let's chat" buttons
  TG-->>G: Telegram copies the post into the group
  Chain->>A: every trade, as it lands
  alt purity breaks (a late bundle, the dev sells)
    A->>TG: edit: "No longer pure at 1:06 after launch: dev sold their whole buy."
    A->>G: comment: the event, with its time
    A->>G: 15:30 · "Watch ended. N independent buyers since launch."
  else the coin dies (market cap under $2.75K)
    A->>TG: edit: "Dead at 0:36 after launch: market cap fell under $2.75K. No longer watched."
  else still pure
    A->>G: 5:00 · "Still pure at 5:00."
    A->>TG: 15:00 · edit: "Still pure at 15:00. No longer watched."
    A->>G: 15:30 · "Watch ended. N independent buyers since launch."
  end
```

## What you see

<p align="center">
  <a href="https://t.me/assayoffice"><img src=".github/assets/telegram.png" alt="Two real Assay Office posts on Telegram. Left: $CHIMGUEST, posted pure at 0:30 on 6 December 2026, edited at 15:00 to say it was still pure. Right: $PAIRD, posted pure on 27 November 2026, edited at 1:06 when the dev sold their whole buy." width="100%"></a>
  <br><sub>Two real posts, captured from Telegram's public embed on 7 December 2026 (UTC). Left: posted 6 December, 12:26 UTC. Right: posted 27 November, 02:59 UTC.</sub>
</p>

**[Assay Office](https://t.me/assayoffice)** on Telegram posted pure launches until 27 December 2026, and never prices. Posts are edited in place,
never deleted. Three real closing lines from the channel:

```
Still pure at 15:00. No longer watched.
No longer pure at 1:06 after launch: dev sold their whole buy.
Dead at 0:36 after launch: market cap fell under $2.75K. No longer watched.
```

Each event also lands in the coin's comment thread, timed from launch. $CHIMGUEST's timeline from the API, as the
thread prints it:

```
5:01  Still pure at 5:00.
15:02  Still pure at 15:00. No longer watched.
15:30  Watch ended. 21 independent buyers since launch.
```

A price move appears only next to what made it, and only when what made it isn't demand: "Up *N*× since launch. *X*%
of the buying since 0:30 came from independent wallets." It's named at 3×, 10×, 30× and 100×, and only when under 10%
of the buying since the post was independent. It says the chart is fake, never that it's going up.

**[assayoffice.xyz](https://assayoffice.xyz)** shows the same thing live: the last 24 hours' numbers, every post, why
coins fail, the tape of every coin judged, and a page per coin with its checklist, the post as sent, and its timeline.

### The pump.fun overlay

<p align="center">
  <a href="https://assayoffice.xyz/tutorials/overlay-highlight.mp4"><img src=".github/assets/overlay.png" alt="The assay panel on a pump.fun coin page, recorded live: PURE, the checklist at 0:30 with five passes and five facts, and since launch: still pure at 5:00, still pure at 15:00, watch ended with 17 independent buyers" width="100%"></a>
  <br><sub>The panel, cropped from a live recording on pump.fun, 4 November 2026. <a href="https://assayoffice.xyz/tutorials/overlay-highlight.mp4">Watch the 48-second highlight</a>.</sub>
</p>

A userscript that puts the verdicts on pump.fun: a badge on every coin link (pure, broke, not pure, dead, few buyers,
judging, not seen), the panel above on each coin page, and a toast when a coin is posted pure. It never reads or touches
a wallet, shows no prices, and sends assay.meex.work nothing but the mint addresses on the page. Install it from
**[assayoffice.xyz/overlay](https://assayoffice.xyz/overlay)** with Tampermonkey or Violentmonkey. The same code builds
as a Manifest V3 extension (`npm run extension`, [details](extension/)); until the store listings are up, Chrome, Edge
and Brave can load the zip from the overlay page by hand.

## The JSON API

The site and the overlay read a small read-only API, and anything else can too: `GET` only, no key, open CORS, each
answer cached at the edge for a few seconds. Times are Unix milliseconds (UTC). Mints are base58.

| endpoint | returns | cached |
|---|---|---|
| `/api/coin/<mint>` | one coin: the launch, the checklist at 0:30 with the fact behind each line, the post as sent and its state, the timeline | 10 s |
| `/api/batch?mints=a,b,…` | up to 100 mints at once, compact: `verdict` (`pure`, `impure`, `not_alive`, `dead`, `pending`), the reason, the post's `kind` and state, and `copyOf`: the earliest launch with the same picture (`mint`, `symbol`, `at`) when that's another coin, the earliest assay has seen (since 4 Nov 2026), else `null`. A mint that's missing wasn't seen; it never means pure | 10 s |
| `/api/posts?limit=50` | every watched coin, newest first, each with its timeline (`limit` 1–200) | 5 s |
| `/api/tape?limit=50` | every coin judged at 0:30, newest first, with the checks it failed (`limit` 1–200) | 5 s |
| `/api/summary` | the last 24 hours: launches, the share both feeds saw, judged, dead, pure, why coins fail, posted against comparison-set breaks, median edit time | 15 s |

A post's `kind` is `posted` (it reached the channel), `control` (held back for the comparison, picked by the first byte
of the mint's SHA-256, as the run picks it), `capped` (the hourly limit) or `unposted` (not held back and never sent).
Only `posted` and `control` are compared, in the summary and on the scorecard.

A judged coin's check also carries `mcUsd`, the market cap the dead rule read at 0:30. A coin also carries `copies`
(every launch on record with the same picture: the first one, how many, by how many creators, and launches per UTC day;
`null` when the picture couldn't be read) and `outcome` (`state`: `graduated`, `open`, `missing` or `unread`, read from
the chain on demand and rationed, with `readMs`, when it was read). Errors are JSON,
`{"error": "..."}`: 400 for something that isn't a mint, 404 for a mint assay hasn't seen. The agent API in
[the full design](docs/api.md) (point-in-time queries, an MCP server, webhooks) isn't built yet.

## Modules and switches

Every module can be turned off. Settings live in [`config/assay.yaml`](config/assay.yaml); any of them can be
overridden for one run without editing the file:

```sh
npm run silent -- --dry                                  # print instead of posting
npm run silent -- --set feeds.websocket=false            # one setting, this run only
ASSAY_FUNDING=false npm run silent                       # the same, as an environment variable
cp config/assay.yaml config/my-instance.yaml             # a whole other config file...
npm run silent -- --config config/my-instance.yaml       # ...used instead of assay.yaml
```

```mermaid
flowchart TB
  subgraph needs ["what each switch needs"]
    direction LR
    g["feeds.grpc"] --- k1["GRPC_TOKEN"]
    w["feeds.websocket"] --- k2["WEBSOCKET_URL or HELIUS_API_KEY"]
    f["funding"] --- k3["RPC_URL or ALCHEMY_API_KEY"]
    t["post.telegram"] --- k4["TELEGRAM_BOT_TOKEN"]
    m["metadata"] --- k5["nothing: public gateways"]
  end
```

| switch | default | what it does | when it's off |
|---|---|---|---|
| `feeds.grpc` | on | every successful pump.fun transaction: launches and trades | launches only; every coin reads as dead at 0:30 |
| `feeds.websocket` | on | a second, independent source of launches | no cross-check between feeds |
| `funding` | on | one-hop funding lookups for early buyers | cheaper; bundles funded from different wallets are only caught when they buy in the launch's first slots |
| `metadata` | on | fetch metadata, image and links | originality rests on the on-chain metadata URI and name/ticker; no link checks |
| `checks.<name>` | on | each rule of the checklist, separately | that rule is skipped, never counted as failed |
| `dead.enabled` | on | coins under `dead.mc_usd` ($2,750) at 0:30 aren't posted; a posted coin that falls under is edited and its watch ends | market cap is ignored (under three outside buyers is still dead) |
| `post.telegram` | off (since 27 Dec 2026) | post pure launches to `post.channel` | judge and watch only: the database and site still fill |
| `post.dry` | off | print posts, edits and comments instead of sending them | — |
| `post.control_share` | 0.2 | the share of pure coins held back as the comparison set | `0` posts every pure coin |
| `watch` | on | the 15-minute watch, edits and threads | post once, never edit |
| `feedback.*` | on | "Disagree with a rule or finding? Let's chat" buttons under posts and on the site | empty links remove the buttons |

The checklist's thresholds (the 5% dev buy, the 30 s posting time, the 15 min watch, the late-bundle share, the posts
an hour) live in [`config/lenses/pure.yaml`](config/lenses/pure.yaml). Every setting is explained in
[Tutorial 4](docs/tutorials/04-configuration.md).

### Keys

You bring your own; none ship with the repo. They go in `.env` (git-ignored), and `npm run doctor` checks each one
against its provider. You only need keys for what you switch on.

| key | for | where to get it |
|---|---|---|
| `GRPC_TOKEN` (or `ALCHEMY_API_KEY`) | `feeds.grpc` | a Yellowstone gRPC provider: Alchemy, Triton, Chainstack, Helius… ([Tutorial 2](docs/tutorials/02-keys.md)) |
| `WEBSOCKET_URL` (or `HELIUS_API_KEY`) | `feeds.websocket` | any Solana websocket; Helius's free plan is enough |
| `RPC_URL` (or `ALCHEMY_API_KEY`) | `funding` | any Solana RPC |
| `TELEGRAM_BOT_TOKEN` | `post.telegram` | @BotFather ([Tutorial 3](docs/tutorials/03-telegram.md)) |
| `ASSAY_API_KEY` | the site's API | any long random string |

The gRPC stream is the only paid part: about 1.1 TB a month, measured on 4 November 2026
([verified](docs/verified.md#the-live-feeds-2026-11-04-60-s-researchstream-smoke)). Providers meter it by the terabyte
or sell it as a flat add-on; [costs](docs/costs.md) compares them at the prices published that day. The websocket fits a
free plan.

## Tutorials

Step by step, in order. Each one ends with a check that it worked.

| | | | video |
|---|---|---|---|
| 1 | [Your first dry run](docs/tutorials/01-quickstart.md) | install, keys, doctor, watch it judge live launches without posting | [▶ 1:12](https://assayoffice.xyz/tutorials/01-quickstart.mp4) |
| 2 | [Getting the keys](docs/tutorials/02-keys.md) | gRPC, RPC and websocket providers, what each costs, how to test them | |
| 3 | [Your Telegram channel](docs/tutorials/03-telegram.md) | the bot, the channel, the discussion group, admin rights, the first real post | [▶ 1:18](https://assayoffice.xyz/tutorials/03-telegram.mp4) |
| 4 | [Configuration](docs/tutorials/04-configuration.md) | every switch and threshold, overrides, and recipes for common setups | |
| 5 | [Running it on a server](docs/tutorials/05-server.md) | a Linux server, systemd, logs, updates, backups | [▶ 1:15](https://assayoffice.xyz/tutorials/05-server.mp4) |
| 6 | [The website](docs/tutorials/06-website.md) | the read-only API and your own copy of the site, on your own domain | [▶ 1:27](https://assayoffice.xyz/tutorials/06-website.mp4) |
| 7 | [Operating it](docs/tutorials/07-operating.md) | the report, reading the numbers, the database, troubleshooting | |

[![Watch tutorial 1: your first dry run](docs/img/tutorials/01-quickstart.png)](https://assayoffice.xyz/tutorials/01-quickstart.mp4)

All four walkthroughs on one page: **[assayoffice.xyz/tutorials](https://assayoffice.xyz/tutorials)**.

## The full design

*Written, reviewed and partly verified on mainnet; not built yet unless it says so.*

The silent run is the first slice of a larger system: curation that weighs every signal by **what it costs to fake**,
across the chain, social presence, mindshare and news, served to agents, a Telegram channel and the pump.fun page
itself.

<p align="center">
  <img src="docs/img/layers.svg" alt="The five layers: L0 reflex under 1.5 s, L1 glance under 30 s, L2 sweep every 3 minutes, L3 deep, L4 review agent" width="100%">
</p>

| piece | status | doc |
|---|---|---|
| L0 reflex + the tape (chain-only checks in seconds) | **running** (as the silent run) | [architecture](docs/architecture.md) |
| the pure checklist, the watch, the thread | **running** | [pure launches](docs/pure.md) |
| an event bus (NATS) and separate processes per layer | designed | [architecture](docs/architecture.md) · [events](docs/events.md) |
| L1 glance (social identity checks), L2 sweep, L3 deep, L4 review agent | designed | [architecture](docs/architecture.md) |
| five dimensions, integrity flags and risk traits | designed | [scoring](docs/scoring.md) · [signals](docs/signals.md) |
| lenses: the same facts read for different risk profiles | designed (lens files exist) | [lenses](docs/lenses.md) |
| wallet reputation: predators, dispersers, snipers | dispersers + the mayhem agent running; the rest designed | [signals](docs/signals.md#6-wallet-reputation) |
| the agent API, MCP server, point-in-time queries | designed (the site's [read-only JSON](#the-json-api) is running) | [api](docs/api.md) |
| the pump.fun overlay | **userscript running** ([install](https://assayoffice.xyz/overlay)); the browser extension built, store listings pending | [overlay](overlay/) · [design](docs/overlay.md) |
| the launch kit for creators | designed | [launch kit](docs/launch-kit.md) |

**The rule behind all of it:** weigh every signal by what it costs to fake. Ten thousand followers are cheap; a
2019 X account that has only ever had one handle isn't. A thousand holders are cheap; a thousand holders funded from a
thousand different places aren't. Whatever looks predictive this month gets gamed next month; what's expensive to fake
stays expensive. [Signals →](docs/signals.md) · [How it gets gamed →](docs/adversarial.md)

## Docs

| | |
|---|---|
| [tutorials](docs/tutorials/) | setup and operation, step by step |
| [verified](docs/verified.md) | every claim about pump.fun checked against its program interface and ~41,500 real launches |
| [pure launches](docs/pure.md) | the checklist, late bundles, the post, edits, the thread, the voice |
| [architecture](docs/architecture.md) | speed (streams, logs, webhooks), the layers, the indexes, the repo layout |
| [signals](docs/signals.md) · [scoring](docs/scoring.md) · [lenses](docs/lenses.md) | the full design's measurements and readings |
| [hypotheses](docs/hypotheses.md) · [assumptions](docs/assumptions.md) | trench beliefs to test, and the design's assumptions with verdicts |
| [costs](docs/costs.md) | providers, the measured stream size, what it costs |
| [events](docs/events.md) · [api](docs/api.md) · [retention](docs/retention.md) · [overlay](docs/overlay.md) · [launch kit](docs/launch-kit.md) · [adversarial](docs/adversarial.md) | the rest of the design |
| [decisions](docs/open-questions.md) | what's settled and what's still open |

## Good to know

- **Pure is about structure at 0:30, not about what happens next.** Of Assay Office's 20 most recent posts (9 November to
  6 December 2026), 3 were still pure at 15:00, 6 broke when the dev sold, 10 died under $2.75K, and 1 has no closing
  edit. That's what the watch and the edits are for.
- **Pure launches are rare.** The channel posted 19 between 24 November and 6 December 2026, so a dry run can go hours
  without a `[dry post]`. The status line shows it working meanwhile.
- **The dead line moves with SOL.** It's $2,750 of market cap, priced from Jupiter's price API, while the bonding
  curve's floor is fixed in SOL. If a price isn't known, the rule is skipped, never guessed.
- **The database only grows.** Trades are kept 3 days (about 3.6 million a day). Launches, checks and early buyers are
  kept for good, because the originality and disperser checks look across all of history. Never delete
  `data/assay.db` on a running instance.
- **Times count from launch.** "0:30" is thirty seconds after the launch was first seen. The API's times are Unix
  milliseconds, UTC.
- **The overlay is tested against mocked pump.fun pages**, because pump.fun's bot check stops a headless browser. If a
  page shows no badges, open an issue with its URL.
- **The JSON API has no uptime promise.** It's the same small service the site uses.
- **Nothing here is advice.** No prices, no predictions, no recommendations. assay reads the chain and the web and never
  signs a transaction.

## Principles

- **Evidence, not verdicts.** Every line is a fact with its number: "this creator launched 14 coins in 30 days", never
  "scam".
- **Read-only.** No contracts, no transactions, no wallets, no keys beyond the API keys you give your own instance.
- **No prices.** Not in the channel, not on the site. A market cap shows up only as the reason a coin is dead.
- **Calibrated on behaviour, not price.** What the dev, the bundle and the holders did. "Went up" isn't a quality.
- **Nothing rewritten.** A broken post is edited to say so, never deleted.

## Feedback

Disagree with a rule or finding? Let's chat: [X](https://x.com/meexworks) · [Telegram](https://t.me/meexworks) ·
or open an issue.

## Brand and license

The mark is a hallmark: the stamp an assay office strikes on metal that passes ([brand/](brand)). Palette: touchstone
`#1A1D22`, gold `#D9A441`, bone `#ECE6D8`. Type: Newsreader, IBM Plex Sans and IBM Plex Mono.

[MIT](LICENSE) © 2026 SHYGUY LLC
