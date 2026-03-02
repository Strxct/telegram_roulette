import {
  bot,
  runFeePayoutBatch,
  runWeeklyTopBroadcast,
  scanDeposits,
  setNextFeePayoutAt,
} from "./bot.js";
import { config } from "./config.js";
import { initDb } from "./db.js";

async function main(): Promise<void> {
  await initDb();

  await bot.telegram.setMyCommands([
    { command: "help", description: "Show help" },
    { command: "link", description: "Link Solana wallet" },
    { command: "wallet", description: "Show linked wallet" },
    { command: "deposit", description: "Show treasury address" },
    { command: "credits", description: "Show your credits" },
    { command: "roulette", description: "Play roulette in group" },
    { command: "withdraw", description: "Withdraw to linked wallet" },
    { command: "groupwallet", description: "Show group pool balances" },
    { command: "weeklytop", description: "Show weekly top 10 in group" },
    { command: "claim", description: "Group owner claim" },
    { command: "claimgroup", description: "Group owner claim" },
    { command: "fees", description: "Show fee balances" },
    { command: "buybackstatus", description: "Show global buyback status" },
    { command: "forcebuyback", description: "Force buyback check/run (admin)" },
    { command: "syncbuybackpool", description: "Sync buyback pool (admin)" },
    { command: "fundhouse", description: "Admin fund house bankroll" },
    { command: "payfeesnow", description: "Run dev/partner payout now" },
    { command: "health", description: "Show treasury/internal health" },
    { command: "syncdeposits", description: "Scan deposits now" },
  ]);

  await bot.launch();
  console.log("Bot started.");

  setInterval(async () => {
    try {
      const credited = await scanDeposits();
      if (credited > 0) {
        console.log(`Auto-scan credited users: ${credited}`);
      }
    } catch (error) {
      console.error("Deposit scan error", error);
    }
  }, config.DEPOSIT_POLL_INTERVAL_MS);

  setNextFeePayoutAt(Date.now() + config.FEE_PAYOUT_INTERVAL_MS);
  setInterval(async () => {
    setNextFeePayoutAt(Date.now() + config.FEE_PAYOUT_INTERVAL_MS);
    try {
      await runFeePayoutBatch();
    } catch (error) {
      console.error("Fee batch payout error", error);
    }
  }, config.FEE_PAYOUT_INTERVAL_MS);

  setInterval(async () => {
    try {
      await runWeeklyTopBroadcast();
    } catch (error) {
      console.error("Weekly top broadcast error", error);
    }
  }, config.WEEKLY_TOP_INTERVAL_MS);

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
