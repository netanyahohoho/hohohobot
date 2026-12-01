// Public status file for the website's transparency dashboard.
//
// This file defines the schema; the site only reads it. All SOL amounts are
// lamports as decimal strings (1 SOL = 1,000,000,000 lamports).

import { renameSync, writeFileSync } from "node:fs";
import type { Ledger } from "./ledger.ts";

export const STATUS_SCHEMA_VERSION = 1;
const RECENT_LIMIT = 50;

export interface Status {
  schemaVersion: number;
  /** ISO 8601, UTC. The site should treat a file older than ~3 cycles as stale. */
  updatedAt: string;
  mint: string;
  wallets: { distributor: string; charity: string | null; gamePrize: string | null; clips: string | null };
  totals: {
    /** SOL confirmed on-chain to holders. */
    holdersPaidLamports: string;
    /** Credited to holders but below the payout threshold or awaiting the next batch. */
    holdersAccruingLamports: string;
    walletsPaid: number;
    cycles: number;
    /**
     * What the fee split paid each recipient, summed over the distributions
     * this bot triggered. Anyone can trigger a distribution on pump.fun, so
     * these are lower bounds, not complete totals. Charity and game-prize are
     * "0" when their wallet is not configured.
     */
    feeDistributions: number;
    charityLamports: string;
    holdersShareLamports: string;
    gamePrizeLamports: string;
    /** The clipping rewards' line; "0" when its wallet is not configured. */
    clipsLamports: string;
  };
  /** The most recent completed cycle, or null if none has run since the bot started. */
  lastCycle: { eligibleHolders: number; snapshots: number } | null;
  /** Newest first, at most 50. Every entry's signature can be opened on Solscan. */
  recent: Array<
    | { type: "holder_payout"; timestamp: string; signature: string; lamports: string; wallets: number }
    | {
        type: "fee_distribution";
        timestamp: string;
        signature: string;
        charityLamports: string;
        holdersLamports: string;
        gamePrizeLamports: string;
        clipsLamports: string;
      }
  >;
}

interface StatusSource {
  mint: { toBase58(): string };
  distributor: { toBase58(): string };
  charityWallet: string | null;
  gamePrizeWallet: string | null;
  clipsWallet?: string | null;
}

export function buildStatus(ledger: Ledger, source: StatusSource, lastCycle: Status["lastCycle"], now: Date): Status {
  const stats = ledger.stats();
  const fees = ledger.feeDistributionTotals();
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    updatedAt: now.toISOString(),
    mint: source.mint.toBase58(),
    wallets: {
      distributor: source.distributor.toBase58(),
      charity: source.charityWallet,
      gamePrize: source.gamePrizeWallet,
      clips: source.clipsWallet ?? null,
    },
    totals: {
      holdersPaidLamports: stats.paidLamports.toString(),
      holdersAccruingLamports: stats.owedLamports.toString(),
      walletsPaid: stats.walletsPaid,
      cycles: stats.cycles,
      feeDistributions: fees.count,
      charityLamports: fees.charityLamports.toString(),
      holdersShareLamports: fees.holdersLamports.toString(),
      gamePrizeLamports: fees.gamePrizeLamports.toString(),
      clipsLamports: fees.clipsLamports.toString(),
    },
    lastCycle,
    recent: ledger.recentActivity(RECENT_LIMIT).map((entry) =>
      entry.type === "holder_payout"
        ? { ...entry, lamports: entry.lamports.toString() }
        : {
            type: entry.type,
            timestamp: entry.timestamp,
            signature: entry.signature,
            charityLamports: entry.charityLamports.toString(),
            holdersLamports: entry.holdersLamports.toString(),
            gamePrizeLamports: entry.gamePrizeLamports.toString(),
            clipsLamports: entry.clipsLamports.toString(),
          },
    ),
  };
}

/** Writes to a temp file and renames, so a reader never sees a half-written file. */
export function writeStatus(path: string, status: Status): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`);
  renameSync(temp, path);
}
