// Holder-rewards distributor.
//
// Each cycle: trigger pump.fun's fee distribution -> snapshot holders at
// random moments -> split the wallet's new SOL pro-rata by time-weighted
// balance -> pay everyone who has reached the payout threshold.
//
//   node src/index.ts                    run forever, one cycle per CYCLE_MINUTES
//   node src/index.ts --once             one cycle with a single snapshot, then exit
//   node src/index.ts --dry-run --once   print what would be paid; sends and stores nothing

import { Connection } from "@solana/web3.js";
import { claimCreatorFees, readFeeDistribution } from "./claim.ts";
import { buildStatus, writeStatus } from "./status.ts";
import { loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { Ledger } from "./ledger.ts";
import { payDue, recoverSignedBatches } from "./payout.ts";
import { fetchTokenProgram, takeSnapshot } from "./snapshot.ts";
import { allocate, computeWeights } from "./weights.ts";
import type { Snapshot } from "./weights.ts";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sol = (lamports: bigint) => `${(Number(lamports) / 1e9).toFixed(6)} SOL`;

/** One random moment inside each equal slice of the cycle, as ms offsets from its start. */
function snapshotOffsets(cycleMs: number, count: number): number[] {
  const slice = cycleMs / count;
  return Array.from({ length: count }, (_, i) => Math.floor(i * slice + Math.random() * slice));
}

async function collectSnapshots(connection: Connection, config: Config): Promise<Snapshot[]> {
  const tokenProgram = await fetchTokenProgram(connection, config.mint);
  if (config.once) return [await takeSnapshot(connection, config.mint, tokenProgram)];

  const cycleMs = config.cycleMinutes * 60_000;
  const start = Date.now();
  const snapshots: Snapshot[] = [];
  for (const offset of snapshotOffsets(cycleMs, config.snapshotsPerCycle)) {
    await sleep(Math.max(0, start + offset - Date.now()));
    try {
      snapshots.push(await takeSnapshot(connection, config.mint, tokenProgram));
    } catch (err) {
      log(`snapshot failed, skipping it: ${(err as Error).message}`);
    }
  }
  await sleep(Math.max(0, start + cycleMs - Date.now()));
  return snapshots;
}

/** Stores what a distribution paid each tracked wallet, for the dashboard. Never blocks payouts. */
async function recordFeeDistribution(connection: Connection, config: Config, ledger: Ledger, signature: string): Promise<void> {
  try {
    const holders = config.distributor.toBase58();
    const wallets = [holders, config.charityWallet, config.gamePrizeWallet, config.clipsWallet].filter((w): w is string => w !== null);
    const deltas = await readFeeDistribution(connection, signature, wallets);
    ledger.recordFeeDistribution({
      signature,
      holdersLamports: deltas.get(holders) ?? 0n,
      charityLamports: config.charityWallet ? (deltas.get(config.charityWallet) ?? 0n) : 0n,
      gamePrizeLamports: config.gamePrizeWallet ? (deltas.get(config.gamePrizeWallet) ?? 0n) : 0n,
      clipsLamports: config.clipsWallet ? (deltas.get(config.clipsWallet) ?? 0n) : 0n,
    });
  } catch (err) {
    log(`could not record fee distribution ${signature}: ${(err as Error).message}`);
  }
}

function publishStatus(config: Config, ledger: Ledger, lastCycle: { eligibleHolders: number; snapshots: number } | null): void {
  if (config.dryRun || !config.statusPath) return;
  try {
    writeStatus(config.statusPath, buildStatus(ledger, config, lastCycle, new Date()));
  } catch (err) {
    log(`could not write ${config.statusPath}: ${(err as Error).message}`);
  }
}

async function runCycle(connection: Connection, config: Config, ledger: Ledger): Promise<void> {
  if (config.keypair && !config.dryRun) {
    const unresolved = await recoverSignedBatches(connection, ledger, log);
    if (unresolved > 0) log(`${unresolved} payout batch(es) still unresolved; no new payouts this cycle`);

    if (config.claimFees) {
      try {
        const signature = await claimCreatorFees(connection, config.mint, config.keypair);
        log(signature ? `creator fees distributed: ${signature}` : "creator fees below pump.fun's minimum, nothing to distribute");
        if (signature) await recordFeeDistribution(connection, config, ledger, signature);
      } catch (err) {
        log(`fee distribution failed, continuing with current balance: ${(err as Error).message}`);
      }
    }
  }

  const snapshots = await collectSnapshots(connection, config);
  if (snapshots.length === 0) {
    log("no snapshots this cycle, skipping");
    publishStatus(config, ledger, null);
    return;
  }

  // Wallets SOL cannot be sent to (found when a payout was rehearsed) earn nothing more: their part goes to the holders who can be paid.
  const weights = computeWeights(snapshots, config.minHoldBaseUnits, new Set([...config.excluded, ...ledger.blocked()]));
  const balance = BigInt(await connection.getBalance(config.distributor, "confirmed"));
  const pot = balance - config.reserveLamports - ledger.liabilities();
  log(`balance ${sol(balance)}, new pot ${sol(pot > 0n ? pot : 0n)}, ${weights.size} eligible holders, ${snapshots.length} snapshot(s)`);

  if (pot >= config.minPotLamports && weights.size > 0) {
    const { allocations, remainder } = allocate(pot, weights);
    if (config.dryRun) {
      for (const [wallet, lamports] of [...allocations].sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, 25)) {
        log(`  would credit ${wallet} ${sol(lamports)}`);
      }
      log(`dry run: ${allocations.size} wallets, ${sol(pot - remainder)} total; nothing stored or sent`);
      return;
    }
    const cycleId = ledger.creditCycle(pot - remainder, allocations);
    log(`cycle ${cycleId}: credited ${sol(pot - remainder)} to ${allocations.size} wallets`);
  } else {
    log("pot below minimum or no eligible holders; nothing credited");
  }

  if (config.dryRun || !config.keypair) return;
  if (ledger.signedBatches().length === 0) {
    await payDue(connection, ledger, config.keypair, config.minPayoutLamports, config.transfersPerTx, log, config.priorityMicroLamports);
  }
  publishStatus(config, ledger, { eligibleHolders: weights.size, snapshots: snapshots.length });

  const stats = ledger.stats();
  log(`totals: ${stats.cycles} cycles, paid ${sol(stats.paidLamports)} to ${stats.walletsPaid} wallets, ${sol(stats.owedLamports)} accruing`);
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2));
  const connection = new Connection(config.rpcUrl, "confirmed");
  const ledger = new Ledger(config.dryRun ? ":memory:" : config.ledgerPath);
  log(`distributor ${config.distributor.toBase58()} for mint ${config.mint.toBase58()}${config.dryRun ? " (dry run)" : ""}`);

  do {
    try {
      await runCycle(connection, config, ledger);
    } catch (err) {
      log(`cycle failed: ${(err as Error).stack ?? err}`);
      if (config.once) process.exitCode = 1;
      else await sleep(60_000);
    }
  } while (!config.once);

  ledger.close();
}

await main();
