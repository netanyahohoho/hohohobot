// SQLite ledger: the source of truth for who is owed what and what was paid.
//
// Money moves through three states:
//   owed            credited to a wallet, not yet in a transaction
//   signed batch    in a signed transaction whose signature is stored BEFORE
//                   it is sent, so a crash can never lead to a double payment
//   confirmed       landed on-chain
// A signed batch that provably never landed is expired and its items go back
// to `owed`.

import { DatabaseSync } from "node:sqlite";

export interface PayoutItem {
  wallet: string;
  lamports: bigint;
}

export interface SignedBatch {
  id: number;
  signature: string;
  lastValidBlockHeight: number;
}

/** What one pump.fun fee distribution paid to each wallet we track. */
export interface FeeDistribution {
  signature: string;
  holdersLamports: bigint;
  charityLamports: bigint;
  gamePrizeLamports: bigint;
  clipsLamports: bigint;
}

export type Activity =
  | { type: "holder_payout"; timestamp: string; signature: string; lamports: bigint; wallets: number }
  | ({ type: "fee_distribution"; timestamp: string } & FeeDistribution);

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS cycles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        pot_lamports INTEGER NOT NULL,
        wallets INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owed (
        wallet TEXT PRIMARY KEY,
        lamports INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        signature TEXT NOT NULL UNIQUE,
        last_valid_block_height INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('signed', 'confirmed', 'expired'))
      );
      CREATE TABLE IF NOT EXISTS batch_items (
        batch_id INTEGER NOT NULL REFERENCES batches(id),
        wallet TEXT NOT NULL,
        lamports INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fee_distributions (
        signature TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        holders_lamports INTEGER NOT NULL,
        charity_lamports INTEGER NOT NULL,
        game_prize_lamports INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocked (
        wallet TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // The clipping rewards' line (added when the split became 50/30/10/10): a ledger made before it
    // gains the column, with 0 for the distributions already recorded.
    const columns = this.db.prepare("PRAGMA table_info(fee_distributions)").all();
    if (!columns.some((column) => column.name === "clips_lamports")) {
      this.db.exec("ALTER TABLE fee_distributions ADD COLUMN clips_lamports INTEGER NOT NULL DEFAULT 0");
    }
  }

  /**
   * A wallet SOL cannot be sent to (Solana refused the transfer in a rehearsal, or it is a program).
   * It is never put in a batch again and earns nothing more; what it was already credited stays on
   * the books, so nothing here is ever paid to anyone else by mistake.
   */
  block(wallet: string, reason: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO blocked (wallet, reason, created_at) VALUES (?, ?, ?)")
      .run(wallet, reason, new Date().toISOString());
  }

  blocked(): Set<string> {
    return new Set(this.db.prepare("SELECT wallet FROM blocked").all().map((row) => row.wallet as string));
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private addOwed(wallet: string, lamports: bigint): void {
    this.db
      .prepare(
        `INSERT INTO owed (wallet, lamports) VALUES (?, ?)
         ON CONFLICT(wallet) DO UPDATE SET lamports = lamports + excluded.lamports`,
      )
      .run(wallet, lamports);
  }

  /** Records a cycle and credits every allocation to `owed`. Returns the cycle id. */
  creditCycle(pot: bigint, allocations: ReadonlyMap<string, bigint>): number {
    return this.transaction(() => {
      const result = this.db
        .prepare("INSERT INTO cycles (created_at, pot_lamports, wallets) VALUES (?, ?, ?)")
        .run(new Date().toISOString(), pot, allocations.size);
      for (const [wallet, lamports] of allocations) this.addOwed(wallet, lamports);
      return Number(result.lastInsertRowid);
    });
  }

  /** Lamports already promised: owed balances plus signed, unresolved batches. */
  liabilities(): bigint {
    const owed = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) AS total FROM owed").get();
    const inFlight = this.db
      .prepare(
        `SELECT COALESCE(SUM(i.lamports), 0) AS total FROM batch_items i
         JOIN batches b ON b.id = i.batch_id WHERE b.status = 'signed'`,
      )
      .get();
    return BigInt(owed!.total as number) + BigInt(inFlight!.total as number);
  }

  /** Wallets whose owed balance has reached the payout threshold. */
  due(minPayout: bigint): PayoutItem[] {
    const rows = this.db
      .prepare("SELECT wallet, lamports FROM owed WHERE lamports >= ? AND wallet NOT IN (SELECT wallet FROM blocked) ORDER BY wallet")
      .all(minPayout);
    return rows.map((row) => ({ wallet: row.wallet as string, lamports: BigInt(row.lamports as number) }));
  }

  /**
   * Moves items from `owed` into a signed batch. Call this after signing and
   * before sending. Fails (and changes nothing) if any item exceeds what the
   * wallet is owed.
   */
  openBatch(items: PayoutItem[], signature: string, lastValidBlockHeight: number): number {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO batches (created_at, signature, last_valid_block_height, status)
           VALUES (?, ?, ?, 'signed')`,
        )
        .run(new Date().toISOString(), signature, lastValidBlockHeight);
      const batchId = Number(result.lastInsertRowid);
      for (const item of items) {
        const debit = this.db
          .prepare("UPDATE owed SET lamports = lamports - ? WHERE wallet = ? AND lamports >= ?")
          .run(item.lamports, item.wallet, item.lamports);
        if (debit.changes !== 1) throw new Error(`payout exceeds owed balance for ${item.wallet}`);
        this.db
          .prepare("INSERT INTO batch_items (batch_id, wallet, lamports) VALUES (?, ?, ?)")
          .run(batchId, item.wallet, item.lamports);
      }
      this.db.exec("DELETE FROM owed WHERE lamports = 0");
      return batchId;
    });
  }

  signedBatches(): SignedBatch[] {
    const rows = this.db
      .prepare("SELECT id, signature, last_valid_block_height FROM batches WHERE status = 'signed' ORDER BY id")
      .all();
    return rows.map((row) => ({
      id: row.id as number,
      signature: row.signature as string,
      lastValidBlockHeight: row.last_valid_block_height as number,
    }));
  }

  confirmBatch(id: number): void {
    const result = this.db.prepare("UPDATE batches SET status = 'confirmed' WHERE id = ? AND status = 'signed'").run(id);
    if (result.changes !== 1) throw new Error(`batch ${id} is not in the signed state`);
  }

  /** The transaction provably did not land: return its items to `owed`. */
  expireBatch(id: number): void {
    this.transaction(() => {
      const result = this.db.prepare("UPDATE batches SET status = 'expired' WHERE id = ? AND status = 'signed'").run(id);
      if (result.changes !== 1) throw new Error(`batch ${id} is not in the signed state`);
      const items = this.db.prepare("SELECT wallet, lamports FROM batch_items WHERE batch_id = ?").all(id);
      for (const item of items) this.addOwed(item.wallet as string, BigInt(item.lamports as number));
    });
  }

  /** Totals for logs and the public dashboard. */
  stats(): { cycles: number; creditedLamports: bigint; paidLamports: bigint; owedLamports: bigint; walletsPaid: number } {
    const cycles = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(pot_lamports), 0) AS total FROM cycles").get()!;
    const paid = this.db
      .prepare(
        `SELECT COALESCE(SUM(i.lamports), 0) AS total, COUNT(DISTINCT i.wallet) AS wallets FROM batch_items i
         JOIN batches b ON b.id = i.batch_id WHERE b.status = 'confirmed'`,
      )
      .get()!;
    const owed = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) AS total FROM owed").get()!;
    return {
      cycles: cycles.n as number,
      creditedLamports: BigInt(cycles.total as number),
      paidLamports: BigInt(paid.total as number),
      owedLamports: BigInt(owed.total as number),
      walletsPaid: paid.wallets as number,
    };
  }

  /** Idempotent: recording the same signature twice keeps the first row. */
  recordFeeDistribution(distribution: FeeDistribution): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO fee_distributions
           (signature, created_at, holders_lamports, charity_lamports, game_prize_lamports, clips_lamports)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        distribution.signature,
        new Date().toISOString(),
        distribution.holdersLamports,
        distribution.charityLamports,
        distribution.gamePrizeLamports,
        distribution.clipsLamports,
      );
  }

  feeDistributionTotals(): { count: number; holdersLamports: bigint; charityLamports: bigint; gamePrizeLamports: bigint; clipsLamports: bigint } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(holders_lamports), 0) AS holders,
                COALESCE(SUM(charity_lamports), 0) AS charity, COALESCE(SUM(game_prize_lamports), 0) AS prize,
                COALESCE(SUM(clips_lamports), 0) AS clips
         FROM fee_distributions`,
      )
      .get()!;
    return {
      count: row.n as number,
      holdersLamports: BigInt(row.holders as number),
      charityLamports: BigInt(row.charity as number),
      gamePrizeLamports: BigInt(row.prize as number),
      clipsLamports: BigInt(row.clips as number),
    };
  }

  /** Confirmed holder payouts and fee distributions, newest first. */
  recentActivity(limit: number): Activity[] {
    const payouts = this.db
      .prepare(
        `SELECT b.id, b.created_at, b.signature, SUM(i.lamports) AS lamports, COUNT(*) AS wallets
         FROM batches b JOIN batch_items i ON i.batch_id = b.id
         WHERE b.status = 'confirmed' GROUP BY b.id ORDER BY b.id DESC LIMIT ?`,
      )
      .all(limit)
      .map((row): Activity => ({
        type: "holder_payout",
        timestamp: row.created_at as string,
        signature: row.signature as string,
        lamports: BigInt(row.lamports as number),
        wallets: row.wallets as number,
      }));
    const distributions = this.db
      .prepare("SELECT * FROM fee_distributions ORDER BY created_at DESC LIMIT ?")
      .all(limit)
      .map((row): Activity => ({
        type: "fee_distribution",
        timestamp: row.created_at as string,
        signature: row.signature as string,
        holdersLamports: BigInt(row.holders_lamports as number),
        charityLamports: BigInt(row.charity_lamports as number),
        gamePrizeLamports: BigInt(row.game_prize_lamports as number),
        clipsLamports: BigInt(row.clips_lamports as number),
      }));
    return [...payouts, ...distributions].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1)).slice(0, limit);
  }

  close(): void {
    this.db.close();
  }
}
