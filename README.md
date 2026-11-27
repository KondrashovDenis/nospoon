# nospoon

> Reference implementation of the Spoon codec, and the relay.

This repo holds two things:

- **`core/`, `transport/`, `cli.py`** — the original Python prototype of the NoSpoon codec (**protocol v1, legacy**). Use it to understand how text becomes Brainfuck and then Spoon bits, or to experiment with encoding locally.
- **`cloudflare/`** — the Cloudflare Worker relay used by the current app (**protocol v2**).

The Flutter app ([nospoon_app](https://github.com/KondrashovDenis/nospoon_app)) started as a port of this codec and has since moved to protocol v2.

## Protocol v1 vs v2

| | v1 (this Python code) | v2 (app ≥ 2.3.0 + relay) |
|---|---|---|
| Message body | bare Spoon `.bin` — encoding, readable by anyone | Spoon `.bin` inside an XChaCha20-Poly1305 envelope keyed from the board key |
| Password | 8-bit hash checked by the client | Argon2id mixed into the encryption key |
| TTL | Brainfuck wrapper with a time token | authenticated header + relay expiry + unpin from IPFS |
| Storage key | Pinata key inside the client | Pinata key is a relay secret; clients talk only to the relay |
| Board address | the board key itself | hash of the board key |

The v1 network commands (`send`, `inbox`) no longer work against the public relay: it only speaks v2. Local `encode` / `decode` work as before.

## Codec pipeline

```
text → brainfuck → ttl wrapper → spoon prefix code → .bin
```

## Modules

- **`core/compiler.py`** — Text to Brainfuck compiler with optimal factorization
- **`core/interpreter.py`** — Brainfuck interpreter with safety limits
- **`core/transcoder.py`** — Spoon prefix code ↔ Brainfuck conversion
- **`core/ttl.py`** — TTL wrapper (time token checked by BF logic)
- **`core/codec.py`** — High-level v1 encode/decode
- **`transport/`** — v1 clients (legacy)
- **`cloudflare/worker.js`** — relay v2

## Relay v2

```
POST /v2/board/:id/publish?ttl=<sec>   body: envelope bytes → {cid, published_at, expires_at}
GET  /v2/board/:id/feed                active messages of a board
GET  /v2/board/:id/blob/:cid           envelope bytes
GET  /stats                            aggregate counters
```

- `:id` is a 32-hex hash of the board key; the relay never sees the key.
- The relay pins envelopes to IPFS via Pinata, keeps a copy in KV until expiry, and unpins expired files on an hourly cron.
- **Fallback:** if Pinata is unreachable, rejects the upload, or no key is set, the message is still accepted and lives only in the relay's KV until it expires. Such entries have `"storage": "relay"` and an id starting with `kv` instead of a CID; `/stats` counts them as `relay_only`. Sending never depends on the third-party storage.
- Limits: 64 KB per message, TTL 60 s – 7 d, rate limits per IP.

Deploy:

```bash
cd cloudflare
wrangler secret put PINATA_JWT   # Pinata key with pinFileToIPFS + unpin
wrangler deploy
```

### Monitoring

Twice an hour the relay pins and immediately unpins a probe envelope — the same kind of binary file a message is — and records the result. A failed real upload is recorded right away.

```
GET /health → {"relay":"ok","storage":"ok|fail|unknown","detail":"pin_http_403","checked_at":…,"relay_only":0,"now":…}
```

`ops/monitor/nospoon-monitor.py` polls `/health` (systemd timer, every 5 minutes) and sends a Telegram message on a state change: relay unreachable, storage rejecting uploads, probe not updating, messages accepted in fallback mode, and recovery. It holds no secrets — messages go through the host's existing notifier script.

## Local codec usage

```bash
pip install -r requirements.txt
python cli.py encode "Hello, spoon" 24h
python cli.py decode message.bin
```

TTL options: `1h` · `6h` · `24h` · `7d` (default: `24h`)

## Related

- [nospoon_app](https://github.com/KondrashovDenis/nospoon_app) — Flutter app (Android, Windows)
- [nospoon.ru](https://nospoon.ru) — landing page with live demo

## License

MIT

---

🥄 *there is no spoon.*
