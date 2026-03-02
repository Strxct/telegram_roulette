# Telegram Roulette Bot (Noob-Friendly Guide)

This is a Telegram roulette bot using:

- Telegraf (Telegram bot framework)
- Solana (for on-chain transfers)
- MongoDB (for internal balances and history)

---

## 1) What this bot does (simple version)

### Player flow

1. Player links a wallet.
2. Player deposits SOL to the treasury wallet.
3. Bot gives player in-bot credits.
4. Player plays roulette in a group.
5. Player withdraws credits back to linked wallet.

### Important: on-chain vs internal balances

- **On-chain (real wallet SOL):** treasury wallet and payout wallets on Solana.
- **Internal (database):** `house_bankroll`, `dev_fee`, `partner_fee`, group claimable and jackpot tracking.

These are related, but not always identical at every moment.

---

## 2) Current fee behavior

### Roulette

When a roulette game is placed, bot sends one on-chain batch transfer to:

- dev wallet
- partner wallet
- group fee wallet
- group jackpot wallet

If destination wallet is brand new, bot auto-adds rent top-up when needed.

Also included:

- **Whale Bet highlight** for high-stakes wagers.
- **Automatic Big Win post** when payout crosses threshold.
- Big win message is auto-pinned as **Last Big Winner** (if bot can pin messages).

### Withdraw

- User receives payout on-chain.
- Withdrawal fee is split:
  - dev portion (immediate payout attempt)
  - partner portion (immediate payout attempt)
  - house portion (internal `house_bankroll`)

### Background payout batch

There is also a periodic batch job for dev/partner fee buckets.
You can trigger it manually with `/payfeesnow`.

---

## 3) Commands

### Player commands

- `/link <wallet>` - link your Solana wallet
- `/wallet` - show linked wallet
- `/deposit` - show treasury deposit address
- `/credits` - show your credit balance
- `/roulette <red|black|green|0-36> <amount_SOL>` - play in group
- `/withdraw <amount_SOL>` - withdraw to linked wallet

### Group commands

- `/groupwallet` - show group fee/jackpot wallets and pool values
- `/claim` or `/claimgroup` - group owner claim (cooldown applies)

### Admin/ops commands

- `/fees` - show fee balances + next payout ETA
- `/health` - show treasury on-chain balance, internal totals, coverage %, next payout ETA
- `/payfeesnow` - run dev/partner payout batch now
- `/syncdeposits` - force deposit scan now
- `/fundhouse <amount_SOL>` - admin-only internal house funding

### Ranking / engagement commands

- `/weeklytop` - show weekly top 10 by wager volume in this group

---

## 4) One-time setup (Windows / beginner)

## Prerequisites

- Node.js 20+
- MongoDB running locally or remotely
- Telegram bot token from BotFather
- Solana treasury wallet public key + secret key

## Install

1. Open project folder.
2. Install dependencies:
   - `npm install`
3. Create `.env` file in project root.
4. Fill all required variables (see next section).
5. Build:
   - `npm run build`
6. Start:
   - dev mode: `npm run dev`
   - production mode: `npm run start`

---

## 5) `.env` reference

Use this as a template:

```dotenv
BOT_TOKEN=
BOT_ADD_ANNOUNCE_GROUP_ID=
HOUSE_ADMIN_TG_USER_ID=

SOLANA_RPC_URL=
TREASURY_SECRET_KEY=
TREASURY_PUBLIC_KEY=

DEV_PAYOUT_WALLET=
PARTNER_PAYOUT_WALLET=

MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DB_NAME=telegram_roulette

DEPOSIT_POLL_INTERVAL_MS=30000
FEE_PAYOUT_INTERVAL_MS=300000
FEE_PAYOUT_MIN_SOL=0.01
WEEKLY_TOP_INTERVAL_MS=604800000

WITHDRAWAL_FEE_BPS=200
ROULETTE_DEV_FEE_BPS=500
ROULETTE_PARTNER_FEE_BPS=500
GROUP_CLAIM_FEE_BPS=500
GROUP_JACKPOT_FEE_BPS=500
BIG_WIN_SOL=0.1
WHALE_BET_SOL=0.2

GROUP_CLAIM_COOLDOWN_DAYS=7
JACKPOT_TRIGGER_SOL=0.05
```

Notes:

- `HOUSE_ADMIN_TG_USER_ID` is required for `/fundhouse`.
- `TREASURY_PUBLIC_KEY` must match `TREASURY_SECRET_KEY`.
- `WITHDRAWAL_FEE_BPS=200` means 2.00%.
- `BIG_WIN_SOL` is the payout threshold for auto big-win posts.
- `WHALE_BET_SOL` is the wager threshold for whale-bet highlight.
- `WEEKLY_TOP_INTERVAL_MS` controls automatic weekly top posting interval.

---

## 6) Running with PM2 (recommended)

For production stability, use compiled start (not watch mode):

1. `npm run build`
2. `pm2 start npm --name Whale_r -- run start`

Useful PM2 commands:

- `pm2 status`
- `pm2 logs Whale_r`
- `pm2 restart Whale_r`
- `pm2 save`

---

## 7) Why roulette may say "House bankroll is low"

Roulette reserves max possible payout before spinning.
If internal `house_bankroll` is too small for that bet, game is blocked.

To raise house bankroll fast:

- Use `/fundhouse <amount_SOL>` (admin only)
- Or let normal game/withdraw flows increase it over time

---

## 8) Quick troubleshooting

### "Next dev/partner payout: schedule not set"

- Bot likely not restarted after update, or scheduler not initialized yet.
- Restart bot, or run `/payfeesnow`.

### Fees not moving to wallets

- Check `pm2 logs Whale_r`
- Confirm treasury has enough SOL for tx + fees
- Confirm payout wallets are valid

### Deposit not credited

- Ensure sender wallet is linked with `/link`
- Wait for confirmations
- Run `/syncdeposits`

---

## 9) Security warnings (important)

- Treasury key is a hot wallet key. Treat as highly sensitive.
- Use dedicated wallet with limited funds.
- Restrict who can run admin commands.
- Do not commit `.env` to git.
