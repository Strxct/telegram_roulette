import { Keypair } from "@solana/web3.js";
import mongoose, { Schema } from "mongoose";
import { config, LAMPORTS_PER_SOL } from "./config.js";

export type DbUser = {
  tg_user_id: number;
  username: string | null;
  linked_wallet: string | null;
  credits_lamports: number;
  total_wagered_lamports: number;
};

export type DbGroup = {
  chat_id: number;
  title: string;
  owner_tg_user_id: number;
  group_fee_wallet: string;
  group_fee_wallet_secret: string;
  owner_claimable_lamports: number;
  last_owner_claim_at: Date | null;
};

function generateWalletRecord(): { publicKey: string; secret: string } {
  const pair = Keypair.generate();
  return {
    publicKey: pair.publicKey.toBase58(),
    secret: JSON.stringify(Array.from(pair.secretKey)),
  };
}

const userSchema = new Schema(
  {
    tg_user_id: { type: Number, required: true, unique: true, index: true },
    username: { type: String, default: null },
    linked_wallet: { type: String, default: null, index: true },
    credits_lamports: { type: Number, required: true, default: 0 },
    total_wagered_lamports: { type: Number, required: true, default: 0 },
  },
  { timestamps: true },
);

const groupSchema = new Schema(
  {
    chat_id: { type: Number, required: true, unique: true, index: true },
    title: { type: String, required: true },
    owner_tg_user_id: { type: Number, required: true },
    group_fee_wallet: {
      type: String,
      required: true,
      default: () => generateWalletRecord().publicKey,
      unique: true,
      index: true,
    },
    group_fee_wallet_secret: {
      type: String,
      required: true,
      default: () => generateWalletRecord().secret,
    },
    owner_claimable_lamports: { type: Number, required: true, default: 0 },
    last_owner_claim_at: { type: Date, default: null },
  },
  { timestamps: true },
);

const groupPlayerSchema = new Schema(
  {
    chat_id: { type: Number, required: true, index: true },
    tg_user_id: { type: Number, required: true, index: true },
    weighted_wager_lamports: { type: Number, required: true, default: 0 },
  },
  { timestamps: true },
);
groupPlayerSchema.index({ chat_id: 1, tg_user_id: 1 }, { unique: true });

const processedDepositSchema = new Schema(
  {
    signature: { type: String, required: true, unique: true, index: true },
    from_wallet: { type: String, required: true },
    lamports: { type: Number, required: true },
    tg_user_id: { type: Number, default: null },
  },
  { timestamps: true },
);

const ledgerSchema = new Schema(
  {
    tg_user_id: { type: Number, default: null },
    chat_id: { type: Number, default: null },
    kind: { type: String, required: true, index: true },
    lamports: { type: Number, required: true },
    meta: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);

const withdrawalSchema = new Schema(
  {
    signature: { type: String, required: true, unique: true, index: true },
    tg_user_id: { type: Number, required: true, index: true },
    to_wallet: { type: String, required: true },
    lamports: { type: Number, required: true },
    status: { type: String, required: true },
  },
  { timestamps: true },
);

const appBalanceSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    lamports: { type: Number, required: true, default: 0 },
  },
  { timestamps: true },
);

const User = mongoose.model("User", userSchema);
const Group = mongoose.model("Group", groupSchema);
const GroupPlayer = mongoose.model("GroupPlayer", groupPlayerSchema);
const ProcessedDeposit = mongoose.model(
  "ProcessedDeposit",
  processedDepositSchema,
);
const Ledger = mongoose.model("Ledger", ledgerSchema);
const Withdrawal = mongoose.model("Withdrawal", withdrawalSchema);
const AppBalance = mongoose.model("AppBalance", appBalanceSchema);

function toDbUser(doc: {
  tg_user_id: number;
  username?: string | null;
  linked_wallet?: string | null;
  credits_lamports: number;
  total_wagered_lamports: number;
}): DbUser {
  return {
    tg_user_id: doc.tg_user_id,
    username: doc.username ?? null,
    linked_wallet: doc.linked_wallet ?? null,
    credits_lamports: doc.credits_lamports,
    total_wagered_lamports: doc.total_wagered_lamports,
  };
}

function toDbGroup(doc: {
  chat_id: number;
  title: string;
  owner_tg_user_id: number;
  group_fee_wallet: string;
  group_fee_wallet_secret: string;
  owner_claimable_lamports: number;
  last_owner_claim_at?: Date | null;
}): DbGroup {
  return {
    chat_id: doc.chat_id,
    title: doc.title,
    owner_tg_user_id: doc.owner_tg_user_id,
    group_fee_wallet: doc.group_fee_wallet,
    group_fee_wallet_secret: doc.group_fee_wallet_secret,
    owner_claimable_lamports: doc.owner_claimable_lamports,
    last_owner_claim_at: doc.last_owner_claim_at ?? null,
  };
}

export async function initDb(): Promise<void> {
  await mongoose.connect(config.MONGODB_URI, {
    dbName: config.MONGODB_DB_NAME,
  });

  try {
    const legacyGroupIndexes = ["jackpot_wallet_1", "jackpot_wallet_secret_1"];
    const existingGroupIndexes = await Group.collection.indexes();
    const existingNames = new Set(existingGroupIndexes.map((idx) => idx.name));
    for (const indexName of legacyGroupIndexes) {
      if (existingNames.has(indexName)) {
        await Group.collection.dropIndex(indexName);
      }
    }
  } catch (error) {
    console.warn("Failed to clean up legacy group indexes:", error);
  }

  await Promise.all([
    AppBalance.updateOne(
      { key: "dev_fee" },
      { $setOnInsert: { lamports: 0 } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "partner_fee" },
      { $setOnInsert: { lamports: 0 } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "house_bankroll" },
      { $setOnInsert: { lamports: 0 } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "buyback_pool" },
      { $setOnInsert: { lamports: 0 } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "buyback_cycles" },
      { $setOnInsert: { lamports: 0 } },
      { upsert: true },
    ),
  ]);
}

export async function ensureUser(
  tgUserId: number,
  username?: string,
): Promise<DbUser> {
  const setFields: Record<string, unknown> = {};
  const setOnInsertFields: Record<string, unknown> = {
    tg_user_id: tgUserId,
    credits_lamports: 0,
    total_wagered_lamports: 0,
    linked_wallet: null,
  };

  if (username) {
    setFields.username = username;
  } else {
    setOnInsertFields.username = null;
  }

  const doc = await User.findOneAndUpdate(
    { tg_user_id: tgUserId },
    {
      $setOnInsert: setOnInsertFields,
      ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
    },
    { upsert: true, new: true },
  ).lean();

  return toDbUser(doc!);
}

export async function getUser(tgUserId: number): Promise<DbUser | null> {
  const doc = await User.findOne({ tg_user_id: tgUserId }).lean();
  return doc ? toDbUser(doc) : null;
}

export async function setLinkedWallet(
  tgUserId: number,
  wallet: string,
): Promise<void> {
  await User.updateOne(
    { tg_user_id: tgUserId },
    { $set: { linked_wallet: wallet } },
  );
}

export async function ensureGroup(
  chatId: number,
  title: string,
  ownerTgUserId: number,
): Promise<DbGroup> {
  const groupFeeWallet = generateWalletRecord();

  let doc: any = await Group.findOneAndUpdate(
    { chat_id: chatId },
    {
      $setOnInsert: {
        chat_id: chatId,
        group_fee_wallet: groupFeeWallet.publicKey,
        group_fee_wallet_secret: groupFeeWallet.secret,
        owner_claimable_lamports: 0,
        last_owner_claim_at: null,
      },
      $set: {
        title,
        owner_tg_user_id: ownerTgUserId,
      },
    },
    { upsert: true, new: true },
  ).lean();

  if (!doc?.group_fee_wallet || !doc?.group_fee_wallet_secret) {
    const generatedGroupFeeWallet = generateWalletRecord();
    doc = await Group.findOneAndUpdate(
      { chat_id: chatId },
      {
        $set: {
          ...(doc?.group_fee_wallet
            ? {}
            : { group_fee_wallet: generatedGroupFeeWallet.publicKey }),
          ...(doc?.group_fee_wallet_secret
            ? {}
            : { group_fee_wallet_secret: generatedGroupFeeWallet.secret }),
        },
      },
      { new: true },
    ).lean();
  }

  if (!doc) {
    const fallback = await Group.findOne({ chat_id: chatId }).lean();
    if (!fallback) throw new Error("Failed to ensure group.");
    doc = fallback;
  }

  return toDbGroup(doc!);
}

export async function getGroup(chatId: number): Promise<DbGroup | null> {
  const doc = await Group.findOne({ chat_id: chatId }).lean();
  return doc ? toDbGroup(doc) : null;
}

export async function getOwnerClaimable(chatId: number): Promise<number> {
  const doc = await Group.findOne(
    { chat_id: chatId },
    { owner_claimable_lamports: 1, _id: 0 },
  ).lean();
  return doc?.owner_claimable_lamports ?? 0;
}

export async function changeUserCredits(
  tgUserId: number,
  deltaLamports: number,
): Promise<void> {
  await User.updateOne(
    { tg_user_id: tgUserId },
    { $inc: { credits_lamports: deltaLamports } },
  );
}

export async function addUserWager(
  chatId: number,
  tgUserId: number,
  wagerLamports: number,
): Promise<void> {
  await Promise.all([
    User.updateOne(
      { tg_user_id: tgUserId },
      { $inc: { total_wagered_lamports: wagerLamports } },
    ),
    GroupPlayer.updateOne(
      { chat_id: chatId, tg_user_id: tgUserId },
      {
        $setOnInsert: { chat_id: chatId, tg_user_id: tgUserId },
        $inc: { weighted_wager_lamports: wagerLamports },
      },
      { upsert: true },
    ),
  ]);
}

export async function allocateFees(
  chatId: number,
  groupClaimableFee: number,
  buybackFee: number,
  devFee: number,
  partnerFee: number,
  houseBankroll: number,
): Promise<void> {
  await Promise.all([
    Group.updateOne(
      { chat_id: chatId },
      {
        $inc: {
          owner_claimable_lamports: groupClaimableFee,
        },
      },
    ),
    AppBalance.updateOne(
      { key: "buyback_pool" },
      { $inc: { lamports: buybackFee } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "dev_fee" },
      { $inc: { lamports: devFee } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "partner_fee" },
      { $inc: { lamports: partnerFee } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "house_bankroll" },
      { $inc: { lamports: houseBankroll } },
      { upsert: true },
    ),
  ]);
}

export async function allocateAppFees(
  devFee: number,
  partnerFee: number,
  houseBankroll: number,
): Promise<void> {
  await Promise.all([
    AppBalance.updateOne(
      { key: "dev_fee" },
      { $inc: { lamports: devFee } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "partner_fee" },
      { $inc: { lamports: partnerFee } },
      { upsert: true },
    ),
    AppBalance.updateOne(
      { key: "house_bankroll" },
      { $inc: { lamports: houseBankroll } },
      { upsert: true },
    ),
  ]);
}

export async function changeAppBalance(
  key:
    | "dev_fee"
    | "partner_fee"
    | "house_bankroll"
    | "buyback_pool"
    | "buyback_cycles",
  deltaLamports: number,
): Promise<void> {
  await AppBalance.updateOne(
    { key },
    { $inc: { lamports: deltaLamports } },
    { upsert: true },
  );
}

export async function consumeAppBalanceIfAvailable(
  key:
    | "dev_fee"
    | "partner_fee"
    | "house_bankroll"
    | "buyback_pool"
    | "buyback_cycles",
  lamports: number,
): Promise<boolean> {
  if (lamports <= 0) return true;

  const result = await AppBalance.updateOne(
    { key, lamports: { $gte: lamports } },
    { $inc: { lamports: -lamports } },
  );

  return result.modifiedCount > 0;
}

export async function consumeAppBalanceIfAvailableBatch(
  key:
    | "dev_fee"
    | "partner_fee"
    | "house_bankroll"
    | "buyback_pool"
    | "buyback_cycles",
  amounts: number[],
): Promise<boolean> {
  const total = amounts.reduce((sum, a) => sum + a, 0);
  if (total <= 0) return true;

  const result = await AppBalance.updateOne(
    { key, lamports: { $gte: total } },
    { $inc: { lamports: -total } },
  );

  return result.modifiedCount > 0;
}

export async function recordDeposit(
  signature: string,
  fromWallet: string,
  lamports: number,
  tgUserId: number | null,
): Promise<boolean> {
  try {
    await ProcessedDeposit.create({
      signature,
      from_wallet: fromWallet,
      lamports,
      tg_user_id: tgUserId,
    });
    return true;
  } catch {
    return false;
  }
}

export async function hasProcessedDeposit(signature: string): Promise<boolean> {
  const count = await ProcessedDeposit.countDocuments({ signature });
  return count > 0;
}

export async function getUsersByWallet(): Promise<
  Array<{ tg_user_id: number; linked_wallet: string }>
> {
  const rows = await User.find(
    { linked_wallet: { $ne: null } },
    { _id: 0, tg_user_id: 1, linked_wallet: 1 },
  ).lean();

  const out: Array<{ tg_user_id: number; linked_wallet: string }> = [];
  for (const row of rows) {
    if (typeof row.linked_wallet === "string") {
      out.push({
        tg_user_id: row.tg_user_id,
        linked_wallet: row.linked_wallet,
      });
    }
  }
  return out;
}

export async function getBalance(
  key:
    | "dev_fee"
    | "partner_fee"
    | "house_bankroll"
    | "buyback_pool"
    | "buyback_cycles",
): Promise<number> {
  const row = await AppBalance.findOne({ key }, { _id: 0, lamports: 1 }).lean();
  return row?.lamports ?? 0;
}

export async function addLedger(
  kind: string,
  lamports: number,
  tgUserId?: number,
  chatId?: number,
  meta?: Record<string, unknown>,
): Promise<void> {
  await Ledger.create({
    tg_user_id: tgUserId ?? null,
    chat_id: chatId ?? null,
    kind,
    lamports,
    meta: meta ?? null,
  });
}

export async function reserveBuybackSwapLamports(options?: {
  enforceTrigger?: boolean;
}): Promise<{
  swapLamports: number;
  poolBeforeLamports: number;
  reserveLamports: number;
} | null> {
  const enforceTrigger = options?.enforceTrigger ?? true;
  const triggerLamports = Math.floor(
    config.JACKPOT_TRIGGER_SOL * LAMPORTS_PER_SOL,
  );
  const reserveLamports = Math.floor(
    config.BUYBACK_RESERVE_SOL * LAMPORTS_PER_SOL,
  );

  for (let i = 0; i < 5; i++) {
    const row = await AppBalance.findOne(
      { key: "buyback_pool" },
      { lamports: 1 },
    ).lean();
    const poolLamports = row?.lamports ?? 0;
    if (enforceTrigger && poolLamports < triggerLamports) return null;

    const swapLamports = poolLamports - reserveLamports;
    if (swapLamports <= 0) return null;

    const result = await AppBalance.updateOne(
      { key: "buyback_pool", lamports: poolLamports },
      { $inc: { lamports: -swapLamports } },
    );

    if (result.modifiedCount > 0) {
      return {
        swapLamports,
        poolBeforeLamports: poolLamports,
        reserveLamports,
      };
    }
  }

  return null;
}

export async function incrementBuybackCycle(): Promise<number> {
  const row = await AppBalance.findOneAndUpdate(
    { key: "buyback_cycles" },
    { $inc: { lamports: 1 } },
    { upsert: true, new: true },
  ).lean();
  return row?.lamports ?? 1;
}

export async function getGroupPlayers(
  chatId: number,
): Promise<Array<{ tg_user_id: number; weighted_wager_lamports: number }>> {
  return GroupPlayer.find(
    { chat_id: chatId },
    { _id: 0, tg_user_id: 1, weighted_wager_lamports: 1 },
  )
    .sort({ weighted_wager_lamports: -1 })
    .lean();
}

export async function reduceOwnerClaimable(
  chatId: number,
  lamports: number,
): Promise<void> {
  await Group.updateOne(
    { chat_id: chatId, owner_claimable_lamports: { $gte: lamports } },
    {
      $inc: { owner_claimable_lamports: -lamports },
      $set: { last_owner_claim_at: new Date() },
    },
  );
}

export async function recordWithdrawal(
  signature: string,
  tgUserId: number,
  toWallet: string,
  lamports: number,
  status: "success" | "failed",
): Promise<void> {
  await Withdrawal.updateOne(
    { signature },
    {
      $set: {
        tg_user_id: tgUserId,
        to_wallet: toWallet,
        lamports,
        status,
      },
    },
    { upsert: true },
  );
}

export async function getAllGroupChatIds(): Promise<number[]> {
  const rows = await Group.find({}, { _id: 0, chat_id: 1 }).lean();
  return rows.map((r) => r.chat_id);
}

export async function getWeeklyTopByWager(
  chatId: number,
  since: Date,
  limit = 10,
): Promise<Array<{ tg_user_id: number; total_wager_lamports: number }>> {
  const rows = await Ledger.aggregate<{
    tg_user_id: number;
    total_wager_lamports: number;
  }>([
    {
      $match: {
        chat_id: chatId,
        kind: "roulette_wager",
        createdAt: { $gte: since },
        tg_user_id: { $ne: null },
      },
    },
    {
      $project: {
        tg_user_id: 1,
        wager: {
          $ifNull: ["$meta.wager", { $abs: "$lamports" }],
        },
      },
    },
    {
      $group: {
        _id: "$tg_user_id",
        total: { $sum: "$wager" },
      },
    },
    { $sort: { total: -1 } },
    { $limit: limit },
    {
      $project: {
        _id: 0,
        tg_user_id: "$_id",
        total_wager_lamports: "$total",
      },
    },
  ]);

  return rows;
}

export async function getUsernamesByIds(
  tgUserIds: number[],
): Promise<Map<number, string | null>> {
  if (tgUserIds.length === 0) return new Map();
  const rows = await User.find(
    { tg_user_id: { $in: tgUserIds } },
    { _id: 0, tg_user_id: 1, username: 1 },
  ).lean();

  const out = new Map<number, string | null>();
  for (const row of rows) {
    out.set(row.tg_user_id, row.username ?? null);
  }
  return out;
}
