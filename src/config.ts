import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const schema = z.object({
  BOT_TOKEN: z.string().min(1),
  BOT_ADD_ANNOUNCE_GROUP_ID: z.preprocess(
    (value) =>
      value === undefined || value === null || value === "" ? undefined : value,
    z.coerce.number().int().optional(),
  ),
  HOUSE_ADMIN_TG_USER_ID: z.preprocess(
    (value) =>
      value === undefined || value === null || value === "" ? undefined : value,
    z.coerce.number().int().optional(),
  ),
  SOLANA_RPC_URL: z.string().url(),
  TREASURY_SECRET_KEY: z.string().min(1),
  TREASURY_PUBLIC_KEY: z.string().min(1),
  BUYBACK_WALLET_SECRET_KEY: z.string().min(1),
  BUYBACK_WALLET_PUBLIC_KEY: z.string().min(1),
  WHALE_TOKEN_MINT: z.string().min(1),
  DEV_PAYOUT_WALLET: z.string().min(1),
  PARTNER_PAYOUT_WALLET: z.string().min(1),
  MONGODB_URI: z.string().min(1),
  MONGODB_DB_NAME: z.string().default("telegram_roulette"),
  DEPOSIT_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
  WITHDRAWAL_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(200),
  ROULETTE_DEV_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(500),
  ROULETTE_PARTNER_FEE_BPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(500),
  GROUP_CLAIM_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(500),
  GROUP_JACKPOT_FEE_BPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(500),
  GROUP_CLAIM_COOLDOWN_DAYS: z.coerce.number().int().min(1).default(7),
  JACKPOT_TRIGGER_SOL: z.coerce.number().positive().default(0.05),
  BUYBACK_RESERVE_SOL: z.coerce.number().nonnegative().default(0.015),
  BUYBACK_SOL_DEV_FEE_BPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(500),
  BUYBACK_TOKEN_DEV_FEE_BPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(1500),
  BIG_WIN_SOL: z.coerce.number().positive().default(0.1),
  WHALE_BET_SOL: z.coerce.number().positive().default(0.2),
  WEEKLY_TOP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(7 * 24 * 60 * 60 * 1000),
  FEE_PAYOUT_INTERVAL_MS: z.coerce.number().int().positive().default(300000),
  FEE_PAYOUT_MIN_SOL: z.coerce.number().positive().default(0.01),
});

export const config = schema.parse(process.env);

export const LAMPORTS_PER_SOL = 1_000_000_000;
