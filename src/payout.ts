// Sends owed SOL in batched transactions. Every batch is written to the
// ledger with its signature before it is sent, and a batch only returns to
// `owed` once the chain proves the transaction can no longer land.

import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import type { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import type { Ledger, PayoutItem } from "./ledger.ts";
import { chunk } from "./weights.ts";

type Log = (message: string) => void;

/** The two compute-budget instructions that lead every batch; transfer n is instruction n + 2. */
const LEADING = 2;
/** A transfer costs 150 compute units and each budget instruction 150; the rest is margin. */
export const unitsFor = (transfers: number) => 2_000 + 300 * transfers;

/**
 * Resolves batches left in the signed state (crash, timeout, RPC error).
 * Returns how many are still unresolved; payouts must wait while any are.
 */
export async function recoverSignedBatches(connection: Connection, ledger: Ledger, log: Log): Promise<number> {
  let unresolved = 0;
  for (const batch of ledger.signedBatches()) {
    // Read the block height first: if the transaction is absent at a height
    // past its last valid one, it can never land.
    const blockHeight = await connection.getBlockHeight("finalized");
    const { value } = await connection.getSignatureStatus(batch.signature, { searchTransactionHistory: true });

    if (value?.err) {
      ledger.expireBatch(batch.id);
      log(`batch ${batch.id} failed on-chain, returned to owed: ${JSON.stringify(value.err)}`);
    } else if (value?.confirmationStatus === "confirmed" || value?.confirmationStatus === "finalized") {
      ledger.confirmBatch(batch.id);
      log(`batch ${batch.id} confirmed: ${batch.signature}`);
    } else if (!value && blockHeight > batch.lastValidBlockHeight) {
      ledger.expireBatch(batch.id);
      log(`batch ${batch.id} expired without landing, returned to owed`);
    } else {
      unresolved += 1;
    }
  }
  return unresolved;
}

/**
 * Wallets among `items` that are programs: a transfer to one goes through, and the SOL is then
 * nobody's. They are blocked in the ledger and left out. A read that fails blocks nobody.
 */
async function withoutPrograms(connection: Connection, ledger: Ledger, items: PayoutItem[], log: Log): Promise<PayoutItem[]> {
  const kept: PayoutItem[] = [];
  for (const group of chunk(items, 100)) {
    let infos: Awaited<ReturnType<Connection["getMultipleAccountsInfo"]>>;
    try {
      infos = await connection.getMultipleAccountsInfo(group.map((item) => new PublicKey(item.wallet)), "confirmed");
    } catch (err) {
      log(`could not look at ${group.length} wallets before paying them (${(err as Error).message}); paying as they are`);
      kept.push(...group);
      continue;
    }
    group.forEach((item, i) => {
      if (infos[i]?.executable) {
        ledger.block(item.wallet, "a program, not a wallet");
        log(`${item.wallet} is a program: never paid, and it earns nothing from now on`);
      } else kept.push(item);
    });
  }
  return kept;
}

/** The refusals that are about the wallet being paid, whoever pays and however much. */
const NOT_PAYABLE = new Set(["ReadonlyLamportChange", "ExecutableLamportChange"]);

/**
 * Which transfer of a batch Solana refused in its rehearsal BECAUSE OF WHO IT PAYS: its place among
 * `items`, or null. Only a refusal that says SOL cannot be put in that account counts. Any other
 * (this wallet being short, above all, which Solana also reports against one transfer) is null:
 * the batch then waits for the next cycle and nobody is blocked for it. Pure, for tests.
 */
export function refusedTransfer(err: unknown): number | null {
  const found = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError;
  if (!Array.isArray(found) || typeof found[0] !== "number" || found[0] < LEADING) return null;
  return typeof found[1] === "string" && NOT_PAYABLE.has(found[1]) ? found[0] - LEADING : null;
}

/** Pays every wallet whose owed balance has reached the threshold. Returns lamports confirmed. */
export async function payDue(
  connection: Connection,
  ledger: Ledger,
  payer: Keypair,
  minPayoutLamports: bigint,
  transfersPerTx: number,
  log: Log,
  priorityMicroLamports = 0,
): Promise<bigint> {
  let paid = 0n;
  const due = await withoutPrograms(connection, ledger, ledger.due(minPayoutLamports), log);
  for (let items of chunk(due, transfersPerTx)) {
    // Rehearsed before anything is signed into the ledger or sent. A wallet Solana will not let SOL
    // reach is blocked and left out, and the rest of its batch is paid: one such wallet must never
    // hold up everybody else. Each round takes one wallet out, so this ends.
    let batch: Awaited<ReturnType<typeof signBatch>> | null = null;
    let stop = false;
    while (items.length > 0) {
      const signed = await signBatch(connection, payer, items, priorityMicroLamports);
      let rehearsal;
      try {
        rehearsal = await connection.simulateTransaction(signed.transaction);
      } catch (err) {
        log(`a batch could not be rehearsed (${(err as Error).message}); stopping payouts for this cycle, nothing was sent`);
        stop = true;
        break;
      }
      if (!rehearsal.value.err) {
        batch = signed;
        break;
      }
      const at = refusedTransfer(rehearsal.value.err);
      if (at === null || at >= items.length) {
        log(`a batch was refused in rehearsal (${JSON.stringify(rehearsal.value.err)}); stopping payouts for this cycle, nothing was sent`);
        stop = true;
        break;
      }
      const bad = items[at];
      ledger.block(bad.wallet, `Solana refuses SOL sent to it: ${JSON.stringify(rehearsal.value.err)}`);
      log(`${bad.wallet} cannot be sent SOL (${JSON.stringify(rehearsal.value.err)}): never paid, and it earns nothing from now on`);
      items = items.filter((_, i) => i !== at);
    }
    if (stop) break;
    if (!batch) continue;

    const total = items.reduce((sum, item) => sum + item.lamports, 0n);
    const { signature, lastValidBlockHeight, blockhash, raw } = batch;
    const batchId = ledger.openBatch(items, signature, lastValidBlockHeight);
    try {
      // Rehearsed above, so the node's own pre-flight is skipped: what is recorded is what is sent.
      await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 5 });
      const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      if (result.value.err) {
        ledger.expireBatch(batchId);
        log(`batch ${batchId} failed on-chain, returned to owed: ${JSON.stringify(result.value.err)}`);
        continue;
      }
      ledger.confirmBatch(batchId);
      paid += total;
      log(`batch ${batchId}: paid ${items.length} wallets, ${total} lamports — ${signature}`);
    } catch (err) {
      // Outcome unknown. Leave it signed; recoverSignedBatches settles it next cycle.
      log(`batch ${batchId} unresolved (${(err as Error).message}); stopping payouts until it is settled`);
      break;
    }
  }
  return paid;
}

async function signBatch(connection: Connection, payer: Keypair, items: PayoutItem[], priorityMicroLamports: number) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight });
  // A batch of transfers needs a few thousand compute units. Left unsaid, it asks for the most a
  // transaction may use, at no priority: the last to be picked up in a busy minute.
  transaction.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: unitsFor(items.length) }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityMicroLamports }),
  );
  for (const item of items) {
    transaction.add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: new PublicKey(item.wallet),
        lamports: item.lamports,
      }),
    );
  }
  transaction.sign(payer);
  if (!transaction.signature) throw new Error("transaction was not signed");
  return {
    transaction,
    signature: bs58.encode(transaction.signature),
    lastValidBlockHeight,
    blockhash,
    raw: transaction.serialize(),
  };
}
