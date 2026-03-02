import { PublicKey } from "@solana/web3.js";
import fs from "node:fs";
import path from "node:path";
import { Input, Telegraf } from "telegraf";
import { config, LAMPORTS_PER_SOL } from "./config.js";
import {
  addLedger,
  allocateAppFees,
  addUserWager,
  allocateFees,
  changeUserCredits,
  changeAppBalance,
  consumeAppBalanceIfAvailable,
  consumeAppBalanceIfAvailableBatch,
  ensureGroup,
  ensureUser,
  getBalance,
  getAllGroupChatIds,
  getGroup,
  getOwnerClaimable,
  getUser,
  getUsernamesByIds,
  getUsersByWallet,
  getWeeklyTopByWager,
  hasProcessedDeposit,
  recordDeposit,
  recordWithdrawal,
  reduceOwnerClaimable,
  reserveBuybackSwapLamports,
  incrementBuybackCycle,
  setLinkedWallet,
} from "./db.js";
import {
  buybackWalletPubkey,
  connection,
  executeWhaleBuyback,
  formatLamports,
  sendSol,
  sendSolBatch,
  sendSolFromSecret,
  treasuryPubkey,
} from "./solana.js";
import {
  colorOf,
  isWin,
  parseBet,
  payoutMultiplier,
  rouletteFrame,
  rouletteSpinAnimation,
  spinWheel,
} from "./roulette.js";

export const bot = new Telegraf(config.BOT_TOKEN);
let nextFeePayoutAtMs: number | null = null;

const TELEGRAM_MIN_API_INTERVAL_MS = 80;
const TELEGRAM_429_RETRY_MAX_ATTEMPTS = 5;
const TELEGRAM_429_RETRY_BUFFER_MS = 500;

type TelegramApiTask<T> = {
  method: string;
  invoke: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const telegramApiQueue: TelegramApiTask<unknown>[] = [];
let telegramApiQueueRunning = false;
let telegramNextAllowedAtMs = 0;

function getRetryAfterSeconds(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const maybe = error as {
    response?: {
      error_code?: number;
      parameters?: { retry_after?: number };
    };
  };

  if (maybe.response?.error_code !== 429) return null;
  const retryAfter = maybe.response.parameters?.retry_after;
  return Number.isFinite(retryAfter) ? Math.max(1, Number(retryAfter)) : 1;
}

function shouldThrottleTelegramMethod(method: string): boolean {
  return (
    method.startsWith("send") ||
    method.startsWith("edit") ||
    method === "deleteMessage" ||
    method === "pinChatMessage" ||
    method === "unpinChatMessage"
  );
}

function getTelegramMethodDelayMs(_method: string): number {
  return TELEGRAM_MIN_API_INTERVAL_MS;
}

async function callTelegramApiWith429Retry<T>(
  method: string,
  invoke: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= TELEGRAM_429_RETRY_MAX_ATTEMPTS; attempt++) {
    try {
      return await invoke();
    } catch (error) {
      const retryAfterSeconds = getRetryAfterSeconds(error);
      if (!retryAfterSeconds || attempt === TELEGRAM_429_RETRY_MAX_ATTEMPTS) {
        throw error;
      }
      await sleep(retryAfterSeconds * 1000 + TELEGRAM_429_RETRY_BUFFER_MS);
    }
  }

  throw new Error(`Telegram API call failed for method: ${method}`);
}

async function processTelegramApiQueue(): Promise<void> {
  if (telegramApiQueueRunning) return;
  telegramApiQueueRunning = true;

  try {
    while (telegramApiQueue.length > 0) {
      const task = telegramApiQueue.shift();
      if (!task) continue;

      const waitMs = Math.max(0, telegramNextAllowedAtMs - Date.now());
      if (waitMs > 0) {
        await sleep(waitMs);
      }

      try {
        const result = await callTelegramApiWith429Retry(
          task.method,
          task.invoke,
        );
        task.resolve(result);
      } catch (error) {
        task.reject(error);
      } finally {
        telegramNextAllowedAtMs =
          Date.now() + getTelegramMethodDelayMs(task.method);
      }
    }
  } finally {
    telegramApiQueueRunning = false;
    if (telegramApiQueue.length > 0) {
      void processTelegramApiQueue();
    }
  }
}

function enqueueTelegramApiCall<T>(
  method: string,
  invoke: () => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    telegramApiQueue.push({
      method,
      invoke,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    void processTelegramApiQueue();
  });
}

const originalCallApi = (
  bot.telegram.callApi as (...args: unknown[]) => Promise<unknown>
).bind(bot.telegram);

(bot.telegram.callApi as (...args: unknown[]) => Promise<unknown>) = (
  ...args: unknown[]
): Promise<unknown> => {
  const method = typeof args[0] === "string" ? args[0] : "unknown";
  if (!shouldThrottleTelegramMethod(method)) {
    return originalCallApi(...args);
  }

  return enqueueTelegramApiCall(method, () => originalCallApi(...args));
};

const mediaDir = path.resolve(process.cwd(), "media");
const groupAddPhotoPath = path.join(mediaDir, "photo_2026-02-26_18-12-13.jpg");
const replyPhotoPath = path.join(mediaDir, "main.jpg");
const buybackPhotoPath = path.join(mediaDir, "buyback.jpg");
function getAnnouncementChatId(): number | null {
  return config.BOT_ADD_ANNOUNCE_GROUP_ID ?? null;
}

function getReplyPhoto(): ReturnType<typeof Input.fromLocalFile> | null {
  if (!fs.existsSync(replyPhotoPath)) return null;
  return Input.fromLocalFile(replyPhotoPath);
}

function getGroupAddPhoto(): ReturnType<typeof Input.fromLocalFile> | null {
  if (!fs.existsSync(groupAddPhotoPath)) return null;
  return Input.fromLocalFile(groupAddPhotoPath);
}

function getBuybackPhoto(): ReturnType<typeof Input.fromLocalFile> | null {
  if (!fs.existsSync(buybackPhotoPath)) return null;
  return Input.fromLocalFile(buybackPhotoPath);
}

bot.use(async (ctx, next) => {
  const originalReply = ctx.reply.bind(ctx);
  const originalReplyWithHTML = ctx.replyWithHTML.bind(ctx);

  ctx.reply = (async (text, extra) => {
    const photo = getReplyPhoto();
    if (!photo) return originalReply(text, extra);
    return ctx.replyWithPhoto(photo, {
      ...(extra ?? {}),
      caption: String(text),
    });
  }) as typeof ctx.reply;

  ctx.replyWithHTML = (async (html, extra) => {
    const photo = getReplyPhoto();
    if (!photo) return originalReplyWithHTML(html, extra);
    return ctx.replyWithPhoto(photo, {
      ...(extra ?? {}),
      parse_mode: "HTML",
      caption: String(html),
    });
  }) as typeof ctx.replyWithHTML;

  await next();
});

function parseSolToLamports(input: string): number | null {
  const n = Number(input);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n * LAMPORTS_PER_SOL);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;

  if (hours > 0) return `${hours}h ${remMinutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  if (error && typeof error === "object") {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.trim().length > 0) {
      return maybeMessage;
    }

    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== "{}") {
        return serialized;
      }
    } catch {
      // ignore JSON serialization errors
    }
  }

  return "Unknown buyback error (no details returned by provider).";
}

type BuybackAttemptResult =
  | {
      status: "executed";
      cycle: number;
      buyback: {
        swapLamports: number;
        solDevFeeLamports: number;
        swapInputLamports: number;
        swapSignature: string;
        solDevFeeSignature: string | null;
        whaleBoughtRaw: string;
        whaleBoughtUi: string;
        whaleBoughtIsEstimated: boolean;
        whaleDevFeeRaw: string;
        tokenDevFeeSignature: string | null;
      };
    }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

function formatBuybackExecutedLines(
  result: Extract<BuybackAttemptResult, { status: "executed" }>,
): string[] {
  const whaleBoughtPrefix = result.buyback.whaleBoughtIsEstimated ? "~" : "";
  return [
    `♻️ <b>Global Buyback #${result.cycle}</b> executed`,
    `Spent: ${formatLamports(result.buyback.swapLamports)}`,
    `Swap input: ${formatLamports(result.buyback.swapInputLamports)}`,
    `Whale bought: <b>${whaleBoughtPrefix}${result.buyback.whaleBoughtUi}</b>`,
    `Swap tx: <code>${result.buyback.swapSignature}</code>`,
  ];
}

async function sendBuybackAnnouncement(
  message: string,
  parseMode?: "HTML",
): Promise<void> {
  const announceChatId = getAnnouncementChatId();
  if (!announceChatId) return;

  const photo = getBuybackPhoto();
  if (photo) {
    await bot.telegram.sendPhoto(announceChatId, photo, {
      caption: message,
      ...(parseMode ? { parse_mode: parseMode } : {}),
    });
    return;
  }

  await bot.telegram.sendMessage(announceChatId, message, {
    ...(parseMode ? { parse_mode: parseMode } : {}),
  });
}

async function attemptGlobalBuyback(
  chatId?: number,
  options?: { force?: boolean },
): Promise<BuybackAttemptResult> {
  const force = options?.force ?? false;
  const triggerLamports = Math.floor(
    config.JACKPOT_TRIGGER_SOL * LAMPORTS_PER_SOL,
  );
  const reserveLamports = Math.floor(
    config.BUYBACK_RESERVE_SOL * LAMPORTS_PER_SOL,
  );
  const onchainLamports = await connection.getBalance(
    buybackWalletPubkey,
    "confirmed",
  );
  if (!force && onchainLamports < triggerLamports) {
    return {
      status: "skipped",
      reason: `on-chain buyback wallet is below trigger (${formatLamports(onchainLamports)} < ${formatLamports(triggerLamports)})`,
    };
  }

  const maxOnchainSwapLamports = Math.max(0, onchainLamports - reserveLamports);
  if (maxOnchainSwapLamports <= 0) {
    return {
      status: "skipped",
      reason: `on-chain buyback wallet must keep reserve ${formatLamports(reserveLamports)}; no SOL available to swap`,
    };
  }

  const buybackReservation = await reserveBuybackSwapLamports({
    enforceTrigger: !force,
  });
  if (!buybackReservation) {
    return {
      status: "skipped",
      reason: force
        ? "internal buyback pool has no swappable amount above reserve"
        : "internal buyback pool is not ready yet",
    };
  }

  const executableSwapLamports = Math.min(
    buybackReservation.swapLamports,
    maxOnchainSwapLamports,
  );

  if (executableSwapLamports <= 0) {
    await changeAppBalance("buyback_pool", buybackReservation.swapLamports);
    return {
      status: "skipped",
      reason: "no executable buyback amount after enforcing on-chain reserve",
    };
  }

  const refundLamports =
    buybackReservation.swapLamports - executableSwapLamports;
  if (refundLamports > 0) {
    await changeAppBalance("buyback_pool", refundLamports);
  }

  try {
    const buyback = await executeWhaleBuyback(executableSwapLamports);
    const cycle = await incrementBuybackCycle();
    await addLedger(
      "buyback_executed",
      -buyback.swapLamports,
      undefined,
      chatId,
      {
        cycle,
        trigger_sol: config.JACKPOT_TRIGGER_SOL,
        reserve_sol: config.BUYBACK_RESERVE_SOL,
        pool_before_lamports: buybackReservation.poolBeforeLamports,
        pool_reserved_lamports: buybackReservation.swapLamports,
        pool_refund_lamports: refundLamports,
        onchain_before_lamports: onchainLamports,
        force,
        swap_lamports: buyback.swapLamports,
        swap_input_lamports: buyback.swapInputLamports,
        sol_dev_fee_lamports: buyback.solDevFeeLamports,
        whale_bought_raw: buyback.whaleBoughtRaw,
        whale_dev_fee_raw: buyback.whaleDevFeeRaw,
        buyback_wallet: buybackWalletPubkey.toBase58(),
        dev_wallet: config.DEV_PAYOUT_WALLET,
        swap_signature: buyback.swapSignature,
        sol_dev_fee_signature: buyback.solDevFeeSignature,
        token_dev_fee_signature: buyback.tokenDevFeeSignature,
      },
    );

    return { status: "executed", cycle, buyback };
  } catch (buybackError) {
    const errorMessage = getErrorMessage(buybackError);
    await changeAppBalance("buyback_pool", buybackReservation.swapLamports);
    await addLedger("buyback_failed", 0, undefined, chatId, {
      trigger_sol: config.JACKPOT_TRIGGER_SOL,
      reserve_sol: config.BUYBACK_RESERVE_SOL,
      pool_before_lamports: buybackReservation.poolBeforeLamports,
      swap_lamports: buybackReservation.swapLamports,
      error: errorMessage,
    });
    return {
      status: "failed",
      reason: errorMessage,
    };
  }
}

export function setNextFeePayoutAt(nextAtMs: number): void {
  nextFeePayoutAtMs = Number.isFinite(nextAtMs)
    ? Math.max(0, Math.floor(nextAtMs))
    : null;
}

async function getWalletRentTopupLamports(wallet: string): Promise<number> {
  const account = await connection.getAccountInfo(new PublicKey(wallet), {
    commitment: "confirmed",
  });
  if (account) return 0;
  return connection.getMinimumBalanceForRentExemption(0, "confirmed");
}

async function getGroupOwnerId(chatId: number): Promise<number | null> {
  try {
    const admins = await bot.telegram.getChatAdministrators(chatId);
    const creator = admins.find((a) => a.status === "creator");
    if (creator) return creator.user.id;
    return admins[0]?.user.id ?? null;
  } catch {
    return null;
  }
}

async function ensureGroupFromContext(
  chatId: number,
  title: string,
  fallbackOwnerTgUserId?: number,
): Promise<void> {
  const owner =
    (await getGroupOwnerId(chatId)) ?? fallbackOwnerTgUserId ?? null;
  if (owner) await ensureGroup(chatId, title, owner);
}

function formatPlayerLabel(
  tgUserId: number,
  username: string | null | undefined,
): string {
  if (username && username.trim().length > 0) {
    return `@${username}`;
  }
  return `<a href="tg://user?id=${tgUserId}">player</a>`;
}

async function tryPinLastBigWinnerMessage(
  chatId: number,
  messageId: number,
): Promise<void> {
  try {
    await bot.telegram.pinChatMessage(chatId, messageId, {
      disable_notification: true,
    });
  } catch {
    // ignore missing permission errors
  }
}

async function buildWeeklyTopMessage(chatId: number): Promise<string | null> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const rows = await getWeeklyTopByWager(chatId, since, 10);
  if (rows.length === 0) return null;

  const ids = rows.map((r) => r.tg_user_id);
  const usernames = await getUsernamesByIds(ids);

  const lines = rows.map((row, index) => {
    const name = formatPlayerLabel(
      row.tg_user_id,
      usernames.get(row.tg_user_id),
    );
    return `${index + 1}. ${name} — ${formatLamports(row.total_wager_lamports)}`;
  });

  return ["🏆 <b>Weekly Top 10 (By Wager Volume)</b>", ...lines].join("\n");
}

export async function runWeeklyTopBroadcast(): Promise<void> {
  const chatIds = await getAllGroupChatIds();
  for (const chatId of chatIds) {
    try {
      const message = await buildWeeklyTopMessage(chatId);
      if (!message) continue;
      await bot.telegram.sendMessage(chatId, message, { parse_mode: "HTML" });
    } catch {
      // ignore per-group failures
    }
  }
}

function didBotJustGetAddedToGroup(ctx: any): boolean {
  const update = ctx.myChatMember;
  if (!update) return false;

  const oldStatus = update.old_chat_member?.status;
  const newStatus = update.new_chat_member?.status;

  const hadAccess =
    oldStatus === "member" ||
    oldStatus === "administrator" ||
    oldStatus === "creator";
  const hasAccessNow =
    newStatus === "member" ||
    newStatus === "administrator" ||
    newStatus === "creator";

  return !hadAccess && hasAccessNow;
}

async function announceBotAddedToGroup(ctx: any): Promise<void> {
  const announceChatId = getAnnouncementChatId();
  if (!announceChatId) return;
  if (!didBotJustGetAddedToGroup(ctx)) return;

  const groupTitle = ctx.chat?.title ?? "Untitled group";
  const announcement = [
    `${groupTitle} community, is now having fun with the Miner Game!`,
    "",
    `${groupTitle}, enjoying the miner game experience.  Join the community and jump in:`,
  ].join("\n");

  const photo = getGroupAddPhoto();
  if (photo) {
    await bot.telegram.sendPhoto(announceChatId, photo, {
      caption: announcement,
    });
    return;
  }

  await bot.telegram.sendMessage(announceChatId, announcement);
}

async function payoutOneFeeBucket(
  key: "dev_fee" | "partner_fee",
  toWallet: string,
  ledgerKind: "dev_fee_batch_payout" | "partner_fee_batch_payout",
): Promise<void> {
  const minLamports = Math.floor(config.FEE_PAYOUT_MIN_SOL * LAMPORTS_PER_SOL);
  const amount = await getBalance(key);
  if (amount < minLamports) return;

  const reserved = await consumeAppBalanceIfAvailable(key, amount);
  if (!reserved) return;

  try {
    const sig = await sendSol(toWallet, amount);
    await addLedger(ledgerKind, -amount, undefined, undefined, {
      key,
      to_wallet: toWallet,
      signature: sig,
      batch: true,
    });
  } catch (error) {
    await changeAppBalance(key, amount);
    await addLedger(`${ledgerKind}_failed`, 0, undefined, undefined, {
      key,
      to_wallet: toWallet,
      amount,
      error: (error as Error).message,
      batch: true,
    });
  }
}

async function payoutExactFeeNow(
  key: "dev_fee" | "partner_fee",
  toWallet: string,
  amount: number,
  ledgerKind: "dev_fee_withdraw_payout" | "partner_fee_withdraw_payout",
): Promise<void> {
  if (amount <= 0) return;

  const reserved = await consumeAppBalanceIfAvailable(key, amount);
  if (!reserved) {
    await addLedger(`${ledgerKind}_skipped`, 0, undefined, undefined, {
      key,
      to_wallet: toWallet,
      amount,
      reason: "insufficient_reserved_balance",
    });
    return;
  }

  try {
    const sig = await sendSol(toWallet, amount);
    await addLedger(ledgerKind, -amount, undefined, undefined, {
      key,
      to_wallet: toWallet,
      signature: sig,
      immediate: true,
    });
  } catch (error) {
    await changeAppBalance(key, amount);
    await addLedger(`${ledgerKind}_failed`, 0, undefined, undefined, {
      key,
      to_wallet: toWallet,
      amount,
      error: (error as Error).message,
      immediate: true,
    });
  }
}

export async function runFeePayoutBatch(): Promise<void> {
  await payoutOneFeeBucket(
    "dev_fee",
    config.DEV_PAYOUT_WALLET,
    "dev_fee_batch_payout",
  );
  await payoutOneFeeBucket(
    "partner_fee",
    config.PARTNER_PAYOUT_WALLET,
    "partner_fee_batch_payout",
  );
}

bot.start(async (ctx) => {
  if (!ctx.from) return;
  await ensureUser(ctx.from.id, ctx.from.username);
  await ctx.reply(
    [
      "Roulette bot is live.",
      `Treasury wallet: ${treasuryPubkey.toBase58()}`,
      "Use /link <solana_wallet> to link wallet.",
      "Use /deposit to see how to fund credits.",
      "Use /roulette <red|black|green|0-36> <amount_SOL>.",
    ].join("\n"),
  );
});

bot.command("help", async (ctx) => {
  await ctx.reply(
    [
      "/link <wallet> - link withdrawal wallet",
      "/wallet - show linked wallet",
      "/deposit - treasury deposit info",
      "/credits - show your credits",
      "/roulette <bet> <amount_SOL> - play in group",
      "/withdraw <amount_SOL> - withdraw credits",
      "/groupwallet - show group wallets and balances",
      "/claim - group owner claims group fees (every 7 days)",
      "/fees - show fee balances",
      "/buybackstatus - show global buyback status",
      "/forcebuyback - force buyback check + run (admin)",
      "/syncbuybackpool - sync tracked buyback pool (admin)",
      "/weeklytop - show weekly top 10 in this group",
      "/fundhouse <amount_SOL> - admin fund house bankroll",
      "/health - show treasury and coverage health",
    ].join("\n"),
  );
});

bot.command("link", async (ctx) => {
  if (!ctx.from || !ctx.message || !("text" in ctx.message)) return;
  await ensureUser(ctx.from.id, ctx.from.username);
  const parts = ctx.message.text.split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply("Usage: /link <solana_wallet>");
    return;
  }

  const wallet = parts[1].trim();
  try {
    new PublicKey(wallet);
  } catch {
    await ctx.reply("Invalid Solana wallet.");
    return;
  }

  await setLinkedWallet(ctx.from.id, wallet);
  await ctx.reply(`Wallet linked: ${wallet}`);
});

bot.command("wallet", async (ctx) => {
  if (!ctx.from) return;
  const user = await getUser(ctx.from.id);
  if (!user?.linked_wallet) {
    await ctx.reply("No linked wallet. Use /link <wallet>.");
    return;
  }
  await ctx.reply(`Linked wallet: ${user.linked_wallet}`);
});

bot.command("deposit", async (ctx) => {
  const walletAddress = treasuryPubkey.toBase58();
  await ctx.replyWithHTML(
    [
      `Send SOL from your linked wallet to:`,
      `<code>${walletAddress}</code>`,
      "Credits are added automatically after confirmations.",
      "Use /syncdeposits if you want to force a scan.",
    ].join("\n"),
  );
});

bot.command("credits", async (ctx) => {
  if (!ctx.from) return;
  await ensureUser(ctx.from.id, ctx.from.username);
  const user = await getUser(ctx.from.id);
  await ctx.reply(`Credits: ${formatLamports(user?.credits_lamports ?? 0)}`);
});

bot.command("groupwallet", async (ctx) => {
  if (
    !ctx.chat ||
    (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")
  ) {
    await ctx.reply("Use this command in a group.");
    return;
  }

  await ensureGroupFromContext(
    ctx.chat.id,
    ctx.chat.title ?? "Untitled group",
    ctx.from?.id,
  );
  const group = await getGroup(ctx.chat.id);
  if (!group) {
    await ctx.reply("Group not initialized yet.");
    return;
  }

  await ctx.reply(
    [
      `Group fee wallet: ${group.group_fee_wallet}`,
      `Global buyback wallet: ${buybackWalletPubkey.toBase58()}`,
      `Group claimable fees: ${formatLamports(group.owner_claimable_lamports)}`,
      `Buyback trigger: ${config.JACKPOT_TRIGGER_SOL.toFixed(4)} SOL`,
      `Buyback reserve: ${config.BUYBACK_RESERVE_SOL.toFixed(4)} SOL`,
    ].join("\n"),
  );
});

async function handleGroupClaim(ctx: any): Promise<void> {
  if (!ctx.from || !ctx.chat) return;
  if (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup") {
    await ctx.reply("Use in the group.");
    return;
  }

  await ensureGroupFromContext(
    ctx.chat.id,
    ctx.chat.title ?? "Untitled group",
    ctx.from?.id,
  );
  const group = await getGroup(ctx.chat.id);
  if (!group) {
    await ctx.reply("Group not found.");
    return;
  }

  if (group.owner_tg_user_id !== ctx.from.id) {
    await ctx.reply("Only the group owner can claim.");
    return;
  }

  await ensureUser(ctx.from.id, ctx.from.username);
  const user = await getUser(ctx.from.id);
  if (!user?.linked_wallet) {
    await ctx.reply("Group owner must link wallet first: /link <wallet>");
    return;
  }

  const claimLamports = await getOwnerClaimable(ctx.chat.id);
  if (claimLamports <= 0) {
    await ctx.reply("Nothing to claim yet.");
    return;
  }

  if (group.last_owner_claim_at) {
    const cooldownMs = config.GROUP_CLAIM_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
    const nextClaimAt = group.last_owner_claim_at.getTime() + cooldownMs;
    const now = Date.now();
    if (now < nextClaimAt) {
      const hoursLeft = Math.ceil((nextClaimAt - now) / (60 * 60 * 1000));
      await ctx.reply(
        `Claim cooldown active. Try again in ~${hoursLeft} hour(s).`,
      );
      return;
    }
  }

  try {
    const sig = await sendSolFromSecret(
      group.group_fee_wallet_secret,
      user.linked_wallet,
      claimLamports,
    );
    await reduceOwnerClaimable(ctx.chat.id, claimLamports);
    await addLedger(
      "group_owner_claim",
      -claimLamports,
      ctx.from.id,
      ctx.chat.id,
      {
        signature: sig,
        from_wallet: group.group_fee_wallet,
      },
    );
    await ctx.reply(`Claim sent: ${formatLamports(claimLamports)}\nTx: ${sig}`);
  } catch (error) {
    await ctx.reply(`Claim failed: ${(error as Error).message}`);
  }
}

bot.command("claim", handleGroupClaim);
bot.command("claimgroup", handleGroupClaim);

bot.command("withdraw", async (ctx) => {
  if (!ctx.from || !ctx.message || !("text" in ctx.message)) return;
  await ensureUser(ctx.from.id, ctx.from.username);

  const user = await getUser(ctx.from.id);
  if (!user?.linked_wallet) {
    await ctx.reply("Link your wallet first with /link <wallet>.");
    return;
  }

  const parts = ctx.message.text.split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply("Usage: /withdraw <amount_SOL>");
    return;
  }

  const lamports = parseSolToLamports(parts[1]);
  if (!lamports) {
    await ctx.reply("Invalid amount.");
    return;
  }

  if ((user.credits_lamports ?? 0) < lamports) {
    await ctx.reply("Insufficient credits.");
    return;
  }

  const withdrawalFee = Math.floor(
    (lamports * config.WITHDRAWAL_FEE_BPS) / 10_000,
  );
  const payoutLamports = lamports - withdrawalFee;

  if (payoutLamports <= 0) {
    await ctx.reply("Amount is too small after withdrawal fee.");
    return;
  }

  const devFee = Math.floor(withdrawalFee * 0.1);
  const partnerFee = Math.floor(withdrawalFee * 0.2);
  const housePart = withdrawalFee - devFee - partnerFee;

  await changeUserCredits(ctx.from.id, -lamports);
  try {
    const sig = await sendSol(user.linked_wallet, payoutLamports);

    if (withdrawalFee > 0) {
      await allocateAppFees(devFee, partnerFee, housePart);
      await addLedger("withdraw_fee", -withdrawalFee, ctx.from.id, undefined, {
        requested: lamports,
        payout: payoutLamports,
        devFee,
        partnerFee,
        housePart,
      });

      await Promise.all([
        payoutExactFeeNow(
          "dev_fee",
          config.DEV_PAYOUT_WALLET,
          devFee,
          "dev_fee_withdraw_payout",
        ),
        payoutExactFeeNow(
          "partner_fee",
          config.PARTNER_PAYOUT_WALLET,
          partnerFee,
          "partner_fee_withdraw_payout",
        ),
      ]);
    }

    await recordWithdrawal(
      sig,
      ctx.from.id,
      user.linked_wallet,
      payoutLamports,
      "success",
    );
    await addLedger("withdraw", -payoutLamports, ctx.from.id, undefined, {
      signature: sig,
      requested: lamports,
      fee: withdrawalFee,
    });
    await ctx.reply(
      [
        `Withdrawal sent: ${formatLamports(payoutLamports)}`,
        `Fee: ${formatLamports(withdrawalFee)} (${(config.WITHDRAWAL_FEE_BPS / 100).toFixed(2)}%)`,
        `Tx: ${sig}`,
      ].join("\n"),
    );
  } catch (error) {
    await changeUserCredits(ctx.from.id, lamports);
    await recordWithdrawal(
      `failed-${Date.now()}`,
      ctx.from.id,
      user.linked_wallet,
      lamports,
      "failed",
    );
    await ctx.reply(`Withdrawal failed: ${(error as Error).message}`);
  }
});

bot.command("roulette", async (ctx) => {
  if (!ctx.from || !ctx.chat || !ctx.message || !("text" in ctx.message))
    return;

  if (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup") {
    await ctx.reply("Play roulette in a group chat.");
    return;
  }

  await ensureUser(ctx.from.id, ctx.from.username);
  await ensureGroupFromContext(
    ctx.chat.id,
    ctx.chat.title ?? "Untitled group",
    ctx.from?.id,
  );
  const group = await getGroup(ctx.chat.id);
  if (!group) {
    await ctx.reply("Group not initialized yet.");
    return;
  }

  const parts = ctx.message.text.split(/\s+/);
  if (parts.length < 3) {
    await ctx.reply("Usage: /roulette <red|black|green|0-36> <amount_SOL>");
    return;
  }

  const bet = parseBet(parts[1]);
  const wager = parseSolToLamports(parts[2]);

  if (!bet || !wager || wager < 10_000_000) {
    await ctx.reply("Invalid bet. Minimum is 0.01 SOL.");
    return;
  }

  const user = await getUser(ctx.from.id);
  if (!user || user.credits_lamports < wager) {
    await ctx.reply("Not enough credits.");
    return;
  }

  const totalRouletteFeeBps =
    config.ROULETTE_DEV_FEE_BPS +
    config.ROULETTE_PARTNER_FEE_BPS +
    config.GROUP_CLAIM_FEE_BPS +
    config.GROUP_JACKPOT_FEE_BPS;
  if (totalRouletteFeeBps > 10_000) {
    await ctx.reply("Fee configuration error. Please contact admin.");
    return;
  }

  const devFee = Math.floor((wager * config.ROULETTE_DEV_FEE_BPS) / 10_000);
  const partnerFee = Math.floor(
    (wager * config.ROULETTE_PARTNER_FEE_BPS) / 10_000,
  );
  const groupClaimableFee = Math.floor(
    (wager * config.GROUP_CLAIM_FEE_BPS) / 10_000,
  );
  const jackpotFee = Math.floor(
    (wager * config.GROUP_JACKPOT_FEE_BPS) / 10_000,
  );
  const housePart =
    wager - devFee - partnerFee - groupClaimableFee - jackpotFee;

  if (housePart < 0) {
    await ctx.reply("Fee configuration error. Please contact admin.");
    return;
  }

  const maxPayout = Math.floor(wager * payoutMultiplier(bet));

  // Calculate rent topup requirements upfront (before reserving)
  const [devRentTopup, partnerRentTopup, groupRentTopup] = await Promise.all([
    getWalletRentTopupLamports(config.DEV_PAYOUT_WALLET),
    getWalletRentTopupLamports(config.PARTNER_PAYOUT_WALLET),
    getWalletRentTopupLamports(group.group_fee_wallet),
  ]);

  const totalRentTopup = devRentTopup + partnerRentTopup + groupRentTopup;

  // Reserve both payout and rent topup atomically
  const reservedHouse = await consumeAppBalanceIfAvailableBatch(
    "house_bankroll",
    [maxPayout, totalRentTopup],
  );
  if (!reservedHouse) {
    await ctx.reply("House bankroll is low right now. Try a smaller bet.");
    return;
  }

  let houseSettled = false;
  let wagerDebited = false;
  let payoutCredited = false;
  let rentTopupReserved = totalRentTopup;

  if (wager >= Math.floor(config.WHALE_BET_SOL * LAMPORTS_PER_SOL)) {
    await ctx.replyWithHTML(
      `🐋 <b>Whale Bet Alert</b>\n${formatPlayerLabel(ctx.from.id, ctx.from.username)} just placed ${formatLamports(wager)} on <b>${parts[1].toLowerCase()}</b>.`,
    );
  }

  try {
    await changeUserCredits(ctx.from.id, -wager);
    wagerDebited = true;

    const rouletteFeeTransferSig = await sendSolBatch([
      {
        toWallet: config.DEV_PAYOUT_WALLET,
        lamports: devFee + devRentTopup,
      },
      {
        toWallet: config.PARTNER_PAYOUT_WALLET,
        lamports: partnerFee + partnerRentTopup,
      },
      {
        toWallet: group.group_fee_wallet,
        lamports: groupClaimableFee + groupRentTopup,
      },
      {
        toWallet: buybackWalletPubkey.toBase58(),
        lamports: jackpotFee,
      },
    ]);

    if (rouletteFeeTransferSig) {
      await addLedger(
        "roulette_fee_onchain_transfer",
        0,
        ctx.from.id,
        ctx.chat.id,
        {
          signature: rouletteFeeTransferSig,
          dev_wallet: config.DEV_PAYOUT_WALLET,
          partner_wallet: config.PARTNER_PAYOUT_WALLET,
          group_fee_wallet: group.group_fee_wallet,
          buyback_wallet: buybackWalletPubkey.toBase58(),
          devFee,
          partnerFee,
          groupClaimableFee,
          jackpotFee,
          rentTopups: {
            dev: devRentTopup,
            partner: partnerRentTopup,
            group: groupRentTopup,
            total: totalRentTopup,
          },
        },
      );
    }

    await allocateFees(ctx.chat.id, groupClaimableFee, jackpotFee, 0, 0, 0);
    await addUserWager(ctx.chat.id, ctx.from.id, wager);
    await addLedger("roulette_wager", -wager, ctx.from.id, ctx.chat.id, {
      bet,
      wager,
      devFee,
      partnerFee,
      groupClaimableFee,
      jackpotFee,
      housePart,
      maxPayout,
    });

    const spinMsg = await ctx.telegram.sendMessage(
      ctx.chat.id,
      rouletteSpinAnimation(0, 0),
    );

    const result = spinWheel();

    for (let i = 1; i <= 7; i++) {
      await sleep(300 + i * 20);
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          spinMsg.message_id,
          undefined,
          rouletteSpinAnimation(result, i),
        );
      } catch (error) {
        // Ignore "message is not modified" errors (happens when animation frames are identical)
        if (
          !(error instanceof Error) ||
          !error.message.includes("message is not modified")
        ) {
          throw error;
        }
      }
    }
    const won = isWin(result, bet);

    let payout = 0;
    if (won) {
      payout = maxPayout;
    }

    await changeAppBalance("house_bankroll", maxPayout - payout + housePart);
    houseSettled = true;

    if (won) {
      await changeUserCredits(ctx.from.id, payout);
      payoutCredited = true;
      await addLedger("roulette_win", payout, ctx.from.id, ctx.chat.id, {
        result,
        color: colorOf(result),
      });

      const bigWinThreshold = Math.floor(config.BIG_WIN_SOL * LAMPORTS_PER_SOL);
      if (payout >= bigWinThreshold) {
        const bigWinText = [
          "🚨 <b>BIG WIN!</b>",
          `Winner: ${formatPlayerLabel(ctx.from.id, ctx.from.username)}`,
          `Payout: <b>${formatLamports(payout)}</b>`,
          `Bet: ${parts[1].toLowerCase()} | Wager: ${formatLamports(wager)}`,
          `Result: ${result} (${colorOf(result)})`,
          "📌 Last Big Winner",
        ].join("\n");

        const msg = await ctx.replyWithHTML(bigWinText);
        await tryPinLastBigWinnerMessage(ctx.chat.id, msg.message_id);
      }
    }

    await ctx.telegram
      .deleteMessage(ctx.chat.id, spinMsg.message_id)
      .catch(() => undefined);

    await ctx.reply(
      [
        `${formatPlayerLabel(ctx.from.id, ctx.from.username)}`,
        `Result: ${result} (${colorOf(result)})`,
        won
          ? `You won ${formatLamports(payout)} 🎉`
          : `You lost ${formatLamports(wager)}.`,
      ].join("\n"),
    );

    const announceChatId = getAnnouncementChatId();
    const shouldRunAutoBuyback =
      announceChatId !== null && ctx.chat.id === announceChatId;
    if (shouldRunAutoBuyback) {
      const buybackResult = await attemptGlobalBuyback(ctx.chat.id);
      if (buybackResult.status === "executed") {
        await sendBuybackAnnouncement(
          formatBuybackExecutedLines(buybackResult).join("\n"),
          "HTML",
        );
      }
    }
  } catch (error) {
    if (!houseSettled) {
      await changeAppBalance("house_bankroll", maxPayout);
    }
    if (rentTopupReserved > 0) {
      await changeAppBalance("house_bankroll", rentTopupReserved);
    }
    if (wagerDebited && !payoutCredited) {
      await changeUserCredits(ctx.from.id, wager);
    }
    await ctx.reply(`Roulette failed: ${(error as Error).message}`);
  }
});

bot.command("forcebuyback", async (ctx) => {
  if (!ctx.from) return;
  if (!config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("HOUSE_ADMIN_TG_USER_ID is not configured.");
    return;
  }
  if (ctx.from.id !== config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("Not authorized.");
    return;
  }

  const announceChatId = getAnnouncementChatId();
  if (!announceChatId) {
    await ctx.reply("BOT_ADD_ANNOUNCE_GROUP_ID is not configured.");
    return;
  }
  if (!ctx.chat || ctx.chat.id !== announceChatId) {
    await ctx.reply("Use /forcebuyback only in the announce group.");
    return;
  }

  const result = await attemptGlobalBuyback(ctx.chat?.id, { force: true });

  if (result.status === "executed") {
    await sendBuybackAnnouncement(
      formatBuybackExecutedLines(result).join("\n"),
      "HTML",
    );
    await ctx.reply("Force buyback executed. Posted in announce group.");
    return;
  }

  if (result.status === "skipped") {
    await sendBuybackAnnouncement(`Buyback not executed: ${result.reason}`);
    await ctx.reply("Force buyback checked. Posted in announce group.");
    return;
  }

});

bot.command("weeklytop", async (ctx) => {
  if (
    !ctx.chat ||
    (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")
  ) {
    await ctx.reply("Use this command in a group.");
    return;
  }

  const message = await buildWeeklyTopMessage(ctx.chat.id);
  if (!message) {
    await ctx.reply("No weekly ranking data yet.");
    return;
  }

  await ctx.replyWithHTML(message);
});

bot.command("payfeesnow", async (ctx) => {
  try {
    await runFeePayoutBatch();
    setNextFeePayoutAt(Date.now() + config.FEE_PAYOUT_INTERVAL_MS);
    await ctx.reply("Dev/partner fee payout batch executed now.");
  } catch (error) {
    await ctx.reply(`Manual fee payout failed: ${(error as Error).message}`);
  }
});

bot.command("fundhouse", async (ctx) => {
  if (!ctx.from || !ctx.message || !("text" in ctx.message)) return;

  if (!config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("HOUSE_ADMIN_TG_USER_ID is not configured.");
    return;
  }

  if (ctx.from.id !== config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("Not authorized.");
    return;
  }

  const parts = ctx.message.text.split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply("Usage: /fundhouse <amount_SOL>");
    return;
  }

  const lamports = parseSolToLamports(parts[1]);
  if (!lamports) {
    await ctx.reply("Invalid amount.");
    return;
  }

  await changeAppBalance("house_bankroll", lamports);
  await addLedger("house_fund_admin", lamports, ctx.from.id, ctx.chat?.id, {
    by: ctx.from.id,
    amount_sol: parts[1],
  });

  const house = await getBalance("house_bankroll");
  await ctx.reply(
    `House bankroll funded by ${formatLamports(lamports)}. New balance: ${formatLamports(house)}`,
  );
});

bot.command("syncbuybackpool", async (ctx) => {
  if (!ctx.from) return;

  if (!config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("HOUSE_ADMIN_TG_USER_ID is not configured.");
    return;
  }

  if (ctx.from.id !== config.HOUSE_ADMIN_TG_USER_ID) {
    await ctx.reply("Not authorized.");
    return;
  }

  const [trackedPool, onchainLamports] = await Promise.all([
    getBalance("buyback_pool"),
    connection.getBalance(buybackWalletPubkey, "confirmed"),
  ]);

  const reserveLamports = Math.floor(
    config.BUYBACK_RESERVE_SOL * LAMPORTS_PER_SOL,
  );
  const targetTrackedPool = Math.max(0, onchainLamports - reserveLamports);
  const delta = targetTrackedPool - trackedPool;

  if (delta !== 0) {
    await changeAppBalance("buyback_pool", delta);
    await addLedger(
      "buyback_pool_sync_admin",
      delta,
      ctx.from.id,
      ctx.chat?.id,
      {
        tracked_before_lamports: trackedPool,
        tracked_after_lamports: targetTrackedPool,
        onchain_lamports: onchainLamports,
        reserve_lamports: reserveLamports,
      },
    );
  }

  await ctx.reply(
    [
      `Buyback pool synced.`,
      `On-chain buyback wallet: ${formatLamports(onchainLamports)}`,
      `Reserve kept: ${formatLamports(reserveLamports)}`,
      `Tracked before: ${formatLamports(trackedPool)}`,
      `Tracked now: ${formatLamports(targetTrackedPool)}`,
      `Delta: ${formatLamports(delta)}`,
    ].join("\n"),
  );
});

bot.command("fees", async (ctx) => {
  const dev = await getBalance("dev_fee");
  const partner = await getBalance("partner_fee");
  const house = await getBalance("house_bankroll");
  const buybackPool = await getBalance("buyback_pool");

  const nextPayoutLine = (() => {
    if (!nextFeePayoutAtMs)
      return "Next dev/partner payout: schedule not set (restart bot or use /payfeesnow)";
    const now = Date.now();
    const remainingMs = Math.max(0, nextFeePayoutAtMs - now);
    return `Next dev/partner payout: in ${formatDuration(remainingMs)}`;
  })();

  await ctx.reply(
    [
      `Dev fee balance: ${formatLamports(dev)}`,
      `Partner fee balance: ${formatLamports(partner)}`,
      `House bankroll balance: ${formatLamports(house)}`,
      `Buyback pool balance: ${formatLamports(buybackPool)}`,
      nextPayoutLine,
    ].join("\n"),
  );
});

bot.command("buybackstatus", async (ctx) => {
  const [buybackPool, buybackCycles, buybackWalletLamports] = await Promise.all(
    [
      getBalance("buyback_pool"),
      getBalance("buyback_cycles"),
      connection.getBalance(buybackWalletPubkey, "confirmed"),
    ],
  );

  const triggerLamports = Math.floor(
    config.JACKPOT_TRIGGER_SOL * LAMPORTS_PER_SOL,
  );
  const reserveLamports = Math.floor(
    config.BUYBACK_RESERVE_SOL * LAMPORTS_PER_SOL,
  );
  const pendingSwapLamports = Math.max(0, buybackPool - reserveLamports);
  const ready = buybackPool >= triggerLamports && pendingSwapLamports > 0;

  await ctx.replyWithHTML(
    [
      "♻️ <b>Global Buyback Status</b>",
      `Buyback wallet: <code>${buybackWalletPubkey.toBase58()}</code>`,
      `On-chain wallet SOL: ${formatLamports(buybackWalletLamports)}`,
      `Tracked buyback pool: ${formatLamports(buybackPool)}`,
      `Total buyback cycles: <b>${buybackCycles}</b>`,
      `Trigger: ${formatLamports(triggerLamports)} | Reserve: ${formatLamports(reserveLamports)}`,
      `Estimated next swap size: ${formatLamports(pendingSwapLamports)}`,
      `Ready now: <b>${ready ? "YES" : "NO"}</b>`,
    ].join("\n"),
  );
});

bot.command("health", async (ctx) => {
  const [treasuryLamports, dev, partner, house, buybackPool] =
    await Promise.all([
      connection.getBalance(treasuryPubkey, "confirmed"),
      getBalance("dev_fee"),
      getBalance("partner_fee"),
      getBalance("house_bankroll"),
      getBalance("buyback_pool"),
    ]);

  const internalTracked = dev + partner + house + buybackPool;
  const coveragePct =
    internalTracked > 0
      ? ((treasuryLamports / internalTracked) * 100).toFixed(2)
      : "100.00";

  const nextPayoutLine = (() => {
    if (!nextFeePayoutAtMs)
      return "Next dev/partner payout: schedule not set (restart bot or use /payfeesnow)";
    const now = Date.now();
    const remainingMs = Math.max(0, nextFeePayoutAtMs - now);
    return `Next dev/partner payout: in ${formatDuration(remainingMs)}`;
  })();

  await ctx.reply(
    [
      `Treasury on-chain: ${formatLamports(treasuryLamports)}`,
      `Internal tracked total (dev+partner+house): ${formatLamports(internalTracked)}`,
      `Coverage: ${coveragePct}%`,
      `Dev fee balance: ${formatLamports(dev)}`,
      `Partner fee balance: ${formatLamports(partner)}`,
      `House bankroll balance: ${formatLamports(house)}`,
      `Buyback pool balance: ${formatLamports(buybackPool)}`,
      nextPayoutLine,
    ].join("\n"),
  );
});

export async function scanDeposits(): Promise<number> {
  const signatures = await connection.getSignaturesForAddress(
    treasuryPubkey,
    { limit: 50 },
    "confirmed",
  );
  const walletMap = new Map<string, number>();
  for (const row of await getUsersByWallet()) {
    walletMap.set(row.linked_wallet, row.tg_user_id);
  }

  let credited = 0;

  for (const item of signatures) {
    const sig = item.signature;
    if (await hasProcessedDeposit(sig)) continue;

    const tx = await connection.getParsedTransaction(sig, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });

    if (!tx?.transaction?.message?.instructions) continue;

    for (const ix of tx.transaction.message.instructions) {
      if (!("parsed" in ix) || !ix.parsed || ix.program !== "system") continue;
      const parsed = ix.parsed as {
        type?: string;
        info?: { destination?: string; source?: string; lamports?: number };
      };

      if (parsed.type !== "transfer") continue;
      const destination = parsed.info?.destination;
      const source = parsed.info?.source;
      const lamports = Number(parsed.info?.lamports ?? 0);

      if (
        !destination ||
        destination !== treasuryPubkey.toBase58() ||
        !source ||
        lamports <= 0
      )
        continue;

      const tgUserId = walletMap.get(source) ?? null;
      const inserted = await recordDeposit(sig, source, lamports, tgUserId);
      if (!inserted) continue;

      if (tgUserId) {
        await changeUserCredits(tgUserId, lamports);
        await addLedger("deposit", lamports, tgUserId, undefined, {
          signature: sig,
          source,
        });
        credited += 1;
      }
    }
  }

  return credited;
}

bot.command("syncdeposits", async (ctx) => {
  try {
    const count = await scanDeposits();
    await ctx.reply(`Deposit scan complete. Credited users: ${count}`);
  } catch (error) {
    await ctx.reply(`Deposit scan failed: ${(error as Error).message}`);
  }
});

bot.on("message", async (ctx, next) => {
  if (ctx.chat.type === "group" || ctx.chat.type === "supergroup") {
    await ensureGroupFromContext(
      ctx.chat.id,
      ctx.chat.title ?? "Untitled group",
      ctx.from?.id,
    );
  }
  await next();
});

bot.on("my_chat_member", async (ctx, next) => {
  if (ctx.chat.type === "group" || ctx.chat.type === "supergroup") {
    await ensureGroupFromContext(
      ctx.chat.id,
      ctx.chat.title ?? "Untitled group",
      ctx.from?.id,
    );

    await announceBotAddedToGroup(ctx);
  }
  await next();
});

bot.catch((error, ctx) => {
  console.error("Bot error", error, ctx.update.update_id);
});
