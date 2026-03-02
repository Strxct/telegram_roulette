import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  getMint,
  getOrCreateAssociatedTokenAccount,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  transferChecked,
} from "@solana/spl-token";
import { config } from "./config.js";

export function parseKeypairFromSecret(secret: string): Keypair {
  const trimmed = secret.trim();
  if (trimmed.startsWith("[")) {
    const bytes = JSON.parse(trimmed) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  }

  const values = trimmed.split(",").map((v) => Number(v.trim()));
  if (values.every((n) => Number.isFinite(n))) {
    return Keypair.fromSecretKey(Uint8Array.from(values));
  }

  throw new Error(
    "TREASURY_SECRET_KEY must be a JSON byte array or comma-separated bytes.",
  );
}

export const connection = new Connection(config.SOLANA_RPC_URL, "confirmed");
export const treasury = parseKeypairFromSecret(config.TREASURY_SECRET_KEY);
export const treasuryPubkey = new PublicKey(config.TREASURY_PUBLIC_KEY);
export const buybackWallet = parseKeypairFromSecret(
  config.BUYBACK_WALLET_SECRET_KEY,
);
export const buybackWalletPubkey = new PublicKey(
  config.BUYBACK_WALLET_PUBLIC_KEY,
);
export const whaleTokenMint = new PublicKey(config.WHALE_TOKEN_MINT);

const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");

if (!treasury.publicKey.equals(treasuryPubkey)) {
  throw new Error("TREASURY_PUBLIC_KEY does not match TREASURY_SECRET_KEY.");
}

if (!buybackWallet.publicKey.equals(buybackWalletPubkey)) {
  throw new Error(
    "BUYBACK_WALLET_PUBLIC_KEY does not match BUYBACK_WALLET_SECRET_KEY.",
  );
}

export async function sendSol(
  toWallet: string,
  lamports: number,
): Promise<string> {
  return sendSolFromKeypair(treasury, toWallet, lamports);
}

export async function sendSolFromSecret(
  fromSecret: string,
  toWallet: string,
  lamports: number,
): Promise<string> {
  const signer = parseKeypairFromSecret(fromSecret);
  return sendSolFromKeypair(signer, toWallet, lamports);
}

export async function sendSolFromKeypair(
  from: Keypair,
  toWallet: string,
  lamports: number,
): Promise<string> {
  const to = new PublicKey(toWallet);
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports,
    }),
  );

  const sig = await connection.sendTransaction(tx, [from], {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

export async function sendSolBatch(
  transfers: Array<{ toWallet: string; lamports: number }>,
): Promise<string | null> {
  const valid = transfers.filter((t) => t.lamports > 0);
  if (valid.length === 0) return null;

  const tx = new Transaction();
  for (const t of valid) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: treasury.publicKey,
        toPubkey: new PublicKey(t.toWallet),
        lamports: t.lamports,
      }),
    );
  }

  const sig = await connection.sendTransaction(tx, [treasury], {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

type JupiterQuoteResponse = {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  routePlan: unknown[];
};

type JupiterSwapResponse = {
  swapTransaction: string;
};

const JUPITER_QUOTE_URLS = [
  "https://quote-api.jup.ag/v6/quote",
  "https://lite-api.jup.ag/swap/v1/quote",
];

const JUPITER_SWAP_URLS = [
  "https://quote-api.jup.ag/v6/swap",
  "https://lite-api.jup.ag/swap/v1/swap",
];

function isTokenAccountNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const maybe = error as { name?: unknown; message?: unknown };
  return (
    maybe.name === "TokenAccountNotFoundError" ||
    (typeof maybe.message === "string" &&
      maybe.message.includes("TokenAccountNotFoundError"))
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromCandidates(
  urls: string[],
  initFactory: () => RequestInit,
  label: string,
): Promise<Response> {
  const errors: string[] = [];

  for (const url of urls) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetchWithTimeout(url, initFactory(), 12000);
        if (!response.ok) {
          const body = await response.text();
          errors.push(`${url} [${response.status}] ${body}`);
          if (response.status >= 500 && attempt < 3) {
            await sleep(400 * attempt);
            continue;
          }
          break;
        }
        return response;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        errors.push(`${url} [attempt ${attempt}] ${reason}`);
        if (attempt < 3) {
          await sleep(500 * attempt);
        }
      }
    }
  }

  throw new Error(
    `${label} failed across endpoints: ${errors.slice(-6).join(" | ")}`,
  );
}

async function getOrCreateAtaWithRetry(
  mint: PublicKey,
  owner: PublicKey,
  tokenProgramId: PublicKey,
): Promise<Awaited<ReturnType<typeof getOrCreateAssociatedTokenAccount>>> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await getOrCreateAssociatedTokenAccount(
        connection,
        buybackWallet,
        mint,
        owner,
        false,
        "confirmed",
        undefined,
        tokenProgramId,
      );
    } catch (error) {
      lastError = error;
      if (!isTokenAccountNotFoundError(error) || attempt === 4) {
        throw error;
      }
      await sleep(500 * attempt);
    }
  }

  throw lastError ?? new Error("Unable to load associated token account.");
}

async function transferCheckedWithRetry(
  source: PublicKey,
  destination: PublicKey,
  amountRaw: bigint,
  decimals: number,
  tokenProgramId: PublicKey,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await transferChecked(
        connection,
        buybackWallet,
        source,
        whaleTokenMint,
        destination,
        buybackWallet,
        amountRaw,
        decimals,
        [],
        { commitment: "confirmed" },
        tokenProgramId,
      );
    } catch (error) {
      lastError = error;
      if (!isTokenAccountNotFoundError(error) || attempt === 4) {
        throw error;
      }
      await sleep(500 * attempt);
    }
  }

  throw lastError ?? new Error("Unable to transfer token fee.");
}

async function resolveMintProgramId(mint: PublicKey): Promise<PublicKey> {
  const mintAccount = await connection.getAccountInfo(mint, "confirmed");
  if (!mintAccount) {
    throw new Error(`Mint account not found: ${mint.toBase58()}`);
  }

  if (mintAccount.owner.equals(TOKEN_PROGRAM_ID)) {
    return TOKEN_PROGRAM_ID;
  }
  if (mintAccount.owner.equals(TOKEN_2022_PROGRAM_ID)) {
    return TOKEN_2022_PROGRAM_ID;
  }

  throw new Error(
    `Unsupported token program for mint ${mint.toBase58()}: ${mintAccount.owner.toBase58()}`,
  );
}

function formatTokenAmountRaw(amountRaw: bigint, decimals: number): string {
  const safeDecimals = Math.max(0, decimals);
  const scale = 10n ** BigInt(safeDecimals);
  const whole = amountRaw / scale;
  const fraction = amountRaw % scale;

  if (safeDecimals === 0) return whole.toString();

  const fractionPadded = fraction.toString().padStart(safeDecimals, "0");
  const fractionTrimmed = fractionPadded.replace(/0+$/, "");
  if (!fractionTrimmed) return whole.toString();
  return `${whole.toString()}.${fractionTrimmed}`;
}

async function fetchJupiterQuote(
  amountLamports: number,
): Promise<JupiterQuoteResponse> {
  const candidateUrls = JUPITER_QUOTE_URLS.map((base) => {
    const url = new URL(base);
    url.searchParams.set("inputMint", WSOL_MINT.toBase58());
    url.searchParams.set("outputMint", whaleTokenMint.toBase58());
    url.searchParams.set("amount", String(amountLamports));
    url.searchParams.set("slippageBps", "100");
    return url.toString();
  });

  const response = await fetchFromCandidates(
    candidateUrls,
    () => ({ method: "GET" }),
    "Jupiter quote",
  );

  return (await response.json()) as JupiterQuoteResponse;
}

async function fetchJupiterSwapTransaction(
  quoteResponse: JupiterQuoteResponse,
): Promise<string> {
  const response = await fetchFromCandidates(
    JUPITER_SWAP_URLS,
    () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse,
        userPublicKey: buybackWallet.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: "auto",
      }),
    }),
    "Jupiter swap build",
  );

  const payload = (await response.json()) as JupiterSwapResponse;
  if (!payload.swapTransaction) {
    throw new Error("Jupiter swap response missing transaction payload.");
  }

  return payload.swapTransaction;
}

export async function executeWhaleBuyback(swapLamports: number): Promise<{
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
}> {
  if (swapLamports <= 0) {
    throw new Error("Buyback swap amount must be > 0.");
  }

  const solDevFeeLamports = Math.floor(
    (swapLamports * config.BUYBACK_SOL_DEV_FEE_BPS) / 10_000,
  );
  const swapInputLamports = swapLamports - solDevFeeLamports;
  if (swapInputLamports <= 0) {
    throw new Error("Buyback swap amount is too small after SOL fee.");
  }

  const tokenProgramId = await resolveMintProgramId(whaleTokenMint);

  const buybackTokenAta = await getOrCreateAtaWithRetry(
    whaleTokenMint,
    buybackWallet.publicKey,
    tokenProgramId,
  );
  const beforeAmountRaw = BigInt(buybackTokenAta.amount.toString());

  let solDevFeeSignature: string | null = null;
  if (solDevFeeLamports > 0) {
    solDevFeeSignature = await sendSolFromKeypair(
      buybackWallet,
      config.DEV_PAYOUT_WALLET,
      solDevFeeLamports,
    );
  }

  const quote = await fetchJupiterQuote(swapInputLamports);
  const swapTxBase64 = await fetchJupiterSwapTransaction(quote);

  const versionedTx = VersionedTransaction.deserialize(
    Buffer.from(swapTxBase64, "base64"),
  );
  versionedTx.sign([buybackWallet]);

  const swapSignature = await connection.sendRawTransaction(
    versionedTx.serialize(),
    {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 5,
    },
  );
  await connection.confirmTransaction(swapSignature, "confirmed");

  const mintInfo = await getMint(
    connection,
    whaleTokenMint,
    "confirmed",
    tokenProgramId,
  );

  let refreshedBuybackTokenAta = await getOrCreateAtaWithRetry(
    whaleTokenMint,
    buybackWallet.publicKey,
    tokenProgramId,
  );

  let observedBoughtRaw = 0n;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const currentAmountRaw = BigInt(refreshedBuybackTokenAta.amount.toString());
    observedBoughtRaw =
      currentAmountRaw > beforeAmountRaw
        ? currentAmountRaw - beforeAmountRaw
        : 0n;
    if (observedBoughtRaw > 0n) break;

    await sleep(400 * attempt);
    refreshedBuybackTokenAta = await getOrCreateAtaWithRetry(
      whaleTokenMint,
      buybackWallet.publicKey,
      tokenProgramId,
    );
  }

  const quotedOutRaw = BigInt(quote.outAmount || "0");
  const whaleBoughtRaw =
    observedBoughtRaw > 0n ? observedBoughtRaw : quotedOutRaw;
  const whaleBoughtIsEstimated = observedBoughtRaw <= 0n && quotedOutRaw > 0n;

  const whaleDevFeeRaw =
    (observedBoughtRaw * BigInt(config.BUYBACK_TOKEN_DEV_FEE_BPS)) / 10_000n;

  let tokenDevFeeSignature: string | null = null;
  if (whaleDevFeeRaw > 0n) {
    const devOwner = new PublicKey(config.DEV_PAYOUT_WALLET);
    const devTokenAta = await getOrCreateAtaWithRetry(
      whaleTokenMint,
      devOwner,
      tokenProgramId,
    );

    tokenDevFeeSignature = await transferCheckedWithRetry(
      refreshedBuybackTokenAta.address,
      devTokenAta.address,
      whaleDevFeeRaw,
      mintInfo.decimals,
      tokenProgramId,
    );
  }

  return {
    swapLamports,
    solDevFeeLamports,
    swapInputLamports,
    swapSignature,
    solDevFeeSignature,
    whaleBoughtRaw: whaleBoughtRaw.toString(),
    whaleBoughtUi: formatTokenAmountRaw(whaleBoughtRaw, mintInfo.decimals),
    whaleBoughtIsEstimated,
    whaleDevFeeRaw: whaleDevFeeRaw.toString(),
    tokenDevFeeSignature,
  };
}

export function formatLamports(lamports: number): string {
  return `${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL`;
}
