// Configuration comes from environment variables (see .env.example).

import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";

/** A transfer smaller than this to an empty wallet fails (rent-exempt minimum is 890,880). */
const MIN_SAFE_PAYOUT_LAMPORTS = 1_000_000n;

export interface Config {
  rpcUrl: string;
  mint: PublicKey;
  /** Public key of the wallet that receives the holder share of creator fees. */
  distributor: PublicKey;
  /** Present only when not in dry-run mode. */
  keypair: Keypair | null;
  /** Minimum average token balance (base units) to earn rewards. */
  minHoldBaseUnits: bigint;
  /** Owed amounts below this keep accruing instead of being sent. */
  minPayoutLamports: bigint;
  /** A cycle is skipped while the distributable pot is below this. */
  minPotLamports: bigint;
  /** Kept in the wallet for transaction fees; never distributed. */
  reserveLamports: bigint;
  cycleMinutes: number;
  snapshotsPerCycle: number;
  transfersPerTx: number;
  excluded: Set<string>;
  ledgerPath: string;
  /** Fee-split recipients, when set: excluded from rewards and tracked in the status file. */
  charityWallet: string | null;
  gamePrizeWallet: string | null;
  /** The clipping rewards' wallet (the fourth line of the 50/30/10/10 split), when set. */
  clipsWallet: string | null;
  /** Priority fee on payout batches, in micro-lamports per compute unit (a batch uses a few thousand units). */
  priorityMicroLamports: number;
  /** Where the public dashboard file is written; null disables it. */
  statusPath: string | null;
  /** Whether to trigger pump.fun's permissionless fee distribution each cycle. */
  claimFees: boolean;
  dryRun: boolean;
  once: boolean;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function integer(name: string, fallback: string): bigint {
  const raw = process.env[name]?.trim() || fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return BigInt(raw);
}

function optionalAddress(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? new PublicKey(value).toBase58() : null;
}

/** DISTRIBUTOR_KEYPAIR is a path to a solana-keygen JSON file (array of 64 numbers). */
function loadKeypair(path: string): Keypair {
  const bytes = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error(`${path} is not a solana-keygen keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

export function loadConfig(argv: string[]): Config {
  const dryRun = argv.includes("--dry-run");
  const once = argv.includes("--once");

  const keypairPath = process.env.DISTRIBUTOR_KEYPAIR?.trim();
  const keypair = keypairPath ? loadKeypair(keypairPath) : null;
  if (!keypair && !dryRun) throw new Error("DISTRIBUTOR_KEYPAIR is required unless --dry-run is set");

  const distributor = keypair ? keypair.publicKey : new PublicKey(required("DISTRIBUTOR_ADDRESS"));

  const minPayoutLamports = integer("MIN_PAYOUT_LAMPORTS", "2000000");
  if (minPayoutLamports < MIN_SAFE_PAYOUT_LAMPORTS) {
    throw new Error(
      `MIN_PAYOUT_LAMPORTS must be at least ${MIN_SAFE_PAYOUT_LAMPORTS}: smaller transfers to empty wallets fail the whole batch`,
    );
  }

  const transfersPerTx = Number(integer("TRANSFERS_PER_TX", "18"));
  if (transfersPerTx < 1 || transfersPerTx > 20) throw new Error("TRANSFERS_PER_TX must be between 1 and 20");

  const cycleMinutes = Number(integer("CYCLE_MINUTES", "60"));
  const snapshotsPerCycle = Number(integer("SNAPSHOTS_PER_CYCLE", "5"));
  if (cycleMinutes < 1 || snapshotsPerCycle < 1) throw new Error("CYCLE_MINUTES and SNAPSHOTS_PER_CYCLE must be at least 1");

  // The charity and game-prize wallets have their own variables so they cannot
  // be forgotten in the list, and so the status file can report what they received.
  const charityWallet = optionalAddress("CHARITY_WALLET");
  const gamePrizeWallet = optionalAddress("GAME_PRIZE_WALLET");
  const clipsWallet = optionalAddress("CLIPS_WALLET");
  const excluded = new Set(
    [charityWallet ?? "", gamePrizeWallet ?? "", clipsWallet ?? "", ...(process.env.EXCLUDED_WALLETS ?? "").split(",")]
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => new PublicKey(entry).toBase58()),
  );
  excluded.add(distributor.toBase58());

  return {
    rpcUrl: required("RPC_URL"),
    mint: new PublicKey(required("TOKEN_MINT")),
    distributor,
    keypair,
    minHoldBaseUnits: integer("MIN_HOLD_BASE_UNITS", "100000000000"),
    minPayoutLamports,
    minPotLamports: integer("MIN_POT_LAMPORTS", "50000000"),
    reserveLamports: integer("RESERVE_LAMPORTS", "20000000"),
    cycleMinutes,
    snapshotsPerCycle,
    transfersPerTx,
    excluded,
    ledgerPath: process.env.LEDGER_PATH?.trim() || "ledger.sqlite",
    charityWallet,
    gamePrizeWallet,
    clipsWallet,
    priorityMicroLamports: Number(integer("PRIORITY_MICROLAMPORTS", "100000")),
    statusPath: (process.env.STATUS_PATH ?? "status.json").trim() || null,
    claimFees: (process.env.CLAIM_FEES ?? "true").trim().toLowerCase() !== "false",
    dryRun,
    once,
  };
}
