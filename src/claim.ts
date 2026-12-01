// Triggers pump.fun's fee distribution for the coin. The instruction is
// permissionless: it pays every recipient in the coin's locked fee split
// (the charity's escrow, this distributor wallet, the game prizes and the
// clipping rewards) according to their on-chain shares.

import { Connection, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { Keypair } from "@solana/web3.js";
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";

/** Returns the transaction signature, or null when there is nothing to distribute yet. */
export async function claimCreatorFees(connection: Connection, mint: PublicKey, payer: Keypair): Promise<string | null> {
  const sdk = new OnlinePumpSdk(connection);

  const status = await sdk.getMinimumDistributableFee(mint, payer.publicKey);
  if (!status.canDistribute) return null;

  const { instructions } = await sdk.buildDistributeCreatorFeesInstructions(mint, { payer: payer.publicKey });
  const transaction = new Transaction().add(...instructions);
  return sendAndConfirmTransaction(connection, transaction, [payer], { commitment: "confirmed" });
}

/**
 * Lamports each wallet gained in a transaction, from its pre/post balances.
 * The fee payer (account 0) has the network fee added back, so the figure is
 * what the wallet received rather than received-minus-fee. Wallets that are
 * not in the transaction, or that lost SOL, get 0.
 */
export function balanceDeltas(
  accountKeys: string[],
  preBalances: number[],
  postBalances: number[],
  fee: number,
  wallets: string[],
): Map<string, bigint> {
  const deltas = new Map<string, bigint>();
  for (const wallet of wallets) {
    const index = accountKeys.indexOf(wallet);
    if (index === -1) {
      deltas.set(wallet, 0n);
      continue;
    }
    const delta = BigInt(postBalances[index]) - BigInt(preBalances[index]) + (index === 0 ? BigInt(fee) : 0n);
    deltas.set(wallet, delta > 0n ? delta : 0n);
  }
  return deltas;
}

/** Reads a confirmed fee-distribution transaction and returns what each tracked wallet received. */
export async function readFeeDistribution(
  connection: Connection,
  signature: string,
  wallets: string[],
): Promise<Map<string, bigint>> {
  const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (!tx?.meta) throw new Error(`transaction ${signature} not found`);
  const keys = tx.transaction.message
    .getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses })
    .keySegments()
    .flat()
    .map((key) => key.toBase58());
  return balanceDeltas(keys, tx.meta.preBalances, tx.meta.postBalances, tx.meta.fee, wallets);
}
