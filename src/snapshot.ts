// Reads every holder's balance for the mint straight from the RPC.

import { Connection, PublicKey } from "@solana/web3.js";
import type { GetProgramAccountsFilter } from "@solana/web3.js";
import type { Snapshot } from "./weights.ts";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const LEGACY_TOKEN_ACCOUNT_SIZE = 165;

/**
 * Addresses Solana itself never lets SOL be sent to: its built-in programs and sysvars (the
 * validator's reserved account keys). A transfer naming one fails with ReadonlyLamportChange, and
 * with it the whole batch it is in.
 *
 * They are listed because several of them, the System Program's among them, are ordinary points on
 * the ed25519 curve, so the "is it a person's wallet" test below takes them for one. Sending tokens
 * to the System Program's address is how people "burn" a memecoin: without this list the first burn
 * of 100,000 tokens would make it a holder, and its batch, the first of every cycle, could never be
 * paid. The incinerator is listed too: SOL sent there is destroyed.
 */
export const NEVER_PAID: ReadonlySet<string> = new Set([
  "11111111111111111111111111111111",
  "1nc1nerator11111111111111111111111111111111",
  "AddressLookupTab1e1111111111111111111111111",
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "ComputeBudget111111111111111111111111111111",
  "Config1111111111111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "Feature111111111111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "LoaderV411111111111111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "StakeConfig11111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "ZkE1Gama1Proof11111111111111111111111111111",
  "ZkTokenProof1111111111111111111111111111111",
  "Sysvar1111111111111111111111111111111111111",
  "Sysvar1nstructions1111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarFees111111111111111111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "SysvarRewards111111111111111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarS1otHistory11111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
]);

/**
 * Whether a token account's owner can be a person's wallet: on the ed25519 curve (anything else is
 * a program-derived address: the bonding curve, the PumpSwap pool, lock vaults) and not one of
 * Solana's own addresses. Pure, for tests.
 */
export function isWallet(ownerBytes: Uint8Array): boolean {
  if (!PublicKey.isOnCurve(ownerBytes)) return false;
  return !NEVER_PAID.has(new PublicKey(ownerBytes).toBase58());
}

/** The token program that owns the mint (pump.fun coins may be SPL Token or Token-2022). */
export async function fetchTokenProgram(connection: Connection, mint: PublicKey): Promise<PublicKey> {
  const info = await connection.getAccountInfo(mint);
  if (!info) throw new Error(`Mint ${mint.toBase58()} does not exist on this cluster`);
  if (info.owner.equals(TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID)) return info.owner;
  throw new Error(`${mint.toBase58()} is not a token mint (owner ${info.owner.toBase58()})`);
}

/**
 * Balance per owner wallet, summed over all of the owner's token accounts.
 *
 * Owners that are not on the ed25519 curve are program-derived addresses —
 * the bonding curve, the PumpSwap pool, lock/vesting vaults — and are left
 * out: they are not people, and SOL sent to them could be unrecoverable.
 * Solana's own addresses (NEVER_PAID) are left out for the same reason.
 */
export async function takeSnapshot(connection: Connection, mint: PublicKey, tokenProgram: PublicKey): Promise<Snapshot> {
  const filters: GetProgramAccountsFilter[] = [{ memcmp: { offset: 0, bytes: mint.toBase58() } }];
  // Token-2022 accounts vary in size (extensions), so only the legacy program gets a size filter.
  if (tokenProgram.equals(TOKEN_PROGRAM_ID)) filters.push({ dataSize: LEGACY_TOKEN_ACCOUNT_SIZE });

  // Token account layout: mint [0,32) | owner [32,64) | amount u64 LE [64,72)
  const accounts = await connection.getProgramAccounts(tokenProgram, {
    filters,
    dataSlice: { offset: 32, length: 40 },
  });

  const snapshot: Snapshot = new Map();
  for (const { account } of accounts) {
    const data = account.data;
    if (data.length < 40) continue;
    const ownerBytes = data.subarray(0, 32);
    if (!isWallet(ownerBytes)) continue;
    const amount = data.readBigUInt64LE(32);
    if (amount === 0n) continue;
    const owner = new PublicKey(ownerBytes).toBase58();
    snapshot.set(owner, (snapshot.get(owner) ?? 0n) + amount);
  }
  return snapshot;
}
