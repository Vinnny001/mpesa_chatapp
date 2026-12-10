# ChatApp M-Pesa server

The only part of ChatApp that talks to Safaricom (Daraja):

- **STK push** for wallet top-ups (customer → paybill)
- **B2C** for withdrawals and ChatApp commission withdrawals (paybill → customer)
- **Account balance** and **transaction status** queries (reconciliation, stuck payouts)
- Safaricom's **callbacks**: every result is passed to the ChatApp API

The money itself (wallets, the ledger, fees, limits, PINs) lives in the ChatApp API. This server only
asks Safaricom to move money when the API tells it to, and reports back what happened.

## How it keeps money safe

- **Never pays twice.** Every request carries the API's own reference for the money movement. Asking
  again with the same reference returns the first request instead of making a new one.
- **Results are never lost.** Each result is kept until the API confirms it (an outbox), retried with
  growing gaps, so a sleeping or restarting API misses nothing.
- **Fake results are refused.** Daraja doesn't sign its callbacks, so every callback URL carries a
  secret token (a wrong one gets a 404). A result is only matched to a request this server made. A
  successful STK result is double-checked with Safaricom (STK query) before any wallet is credited.
- **Unclear payouts aren't guessed.** A payout with no clear answer is marked `timeout`. The API holds
  the money for an admin to check (transaction status query) instead of refunding or settling it.
- **Late top-ups are chased.** An STK push with no callback after a minute is checked with Safaricom
  directly; one never answered within 10 minutes is marked failed.
- Only the ChatApp API can call `/internal/*` (shared secret in `X-Internal-Secret`).

## Run it

```bash
npm install
cp .env.example .env   # then fill it in (never commit .env)
npm start              # listens on PORT (default 5160)
```

**Test mode:** `MPESA_MOCK=1` simulates Safaricom: no request leaves the machine and no money moves.
A number ending in `000` behaves like a customer who cancels, or an invalid payout number. Test mode
is refused when `NODE_ENV=production`.

## Deploy (Render)

1. New **Web Service** from this repository. Build command: `npm install`. Start command: `npm start`.
2. Set the environment variables from `.env.example`. Mainly:
   - `MONGO_URI`: the same database as the ChatApp API.
   - `API_INTERNAL_URL`: the ChatApp API's address. `MPESA_INTERNAL_SECRET`: a long random string;
     set the **same value** as `MPESA_INTERNAL_SECRET` on the ChatApp API.
   - `MPESA_PUBLIC_URL`: **this service's own URL** (for example
     `https://chatapp-mpesa.onrender.com`), and `MPESA_CALLBACK_TOKEN`: a long random string.
     Safaricom's results go to `<MPESA_PUBLIC_URL>/api/webhooks/mpesa/<kind>/<token>`. Until both
     are set, top-ups and payouts are refused rather than sending results to the wrong place.
   - `MPESA_ENV=production` and the Daraja credentials (consumer key/secret, shortcode, passkey,
     B2C initiator and security credential).
3. On the ChatApp API service set `MPESA_SERVICE_URL` (this service's URL) and `MPESA_INTERNAL_SECRET`.
4. Check it: the admin page → Money shows the server's mode, and **Check M-Pesa balance** asks
   Safaricom for the paybill balance.

Keep the service awake (a paid instance, or an uptime ping on `/health`). Safaricom retries callbacks
only briefly, although late top-ups are also chased with STK queries.

## Endpoints

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | anyone | Up? |
| GET | `/internal/health?check=1` | API | Mode, and whether the credentials work (OAuth token only) |
| POST | `/internal/stk` | API | `{ ref, phone, amount }`: STK push for a top-up |
| POST | `/internal/b2c` | API | `{ ref, phone, amount, remarks }`: payout |
| POST | `/internal/balance` | API | `{ ref }`: paybill balance (answer comes later) |
| POST | `/internal/status` | API | `{ forRef }`: what happened to a payout (answer comes later) |
| GET | `/internal/txn/:ref` | API | One request and its result |
| POST | `/api/webhooks/mpesa/:kind/:token` | Safaricom | `stk`, `b2c`, `b2c-timeout`, `balance`, `balance-timeout`, `status`, `status-timeout` |

Results are sent to the API at `POST {API_INTERNAL_URL}/api/internal/mpesa`.
