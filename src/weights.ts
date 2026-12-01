// Pure reward maths. No network, no I/O — everything here is unit-tested.

/** Owner wallet (base58) -> token balance in base units, at one moment. */
export type Snapshot = Map<string, bigint>;

/**
 * Time-weighted holder weights for one cycle.
 *
 * weight = sum of the wallet's balance over every snapshot (absent = 0), so a
 * wallet that only held for one of five snapshots earns a fifth of what a
 * wallet holding the same amount all cycle earns. A wallet is eligible when
 * its average balance is at least `minBalance`.
 */
export function computeWeights(
  snapshots: Snapshot[],
  minBalance: bigint,
  excluded: ReadonlySet<string>,
): Map<string, bigint> {
  const weights = new Map<string, bigint>();
  if (snapshots.length === 0) return weights;

  for (const snapshot of snapshots) {
    for (const [owner, balance] of snapshot) {
      if (excluded.has(owner) || balance <= 0n) continue;
      weights.set(owner, (weights.get(owner) ?? 0n) + balance);
    }
  }

  const threshold = minBalance * BigInt(snapshots.length);
  for (const [owner, weight] of weights) {
    if (weight < threshold) weights.delete(owner);
  }
  return weights;
}

/**
 * Splits `pot` lamports pro-rata by weight, rounding each share down.
 * `remainder` (rounding dust) is not allocated; it stays in the distributor
 * wallet and is part of the next cycle's pot.
 */
export function allocate(
  pot: bigint,
  weights: ReadonlyMap<string, bigint>,
): { allocations: Map<string, bigint>; remainder: bigint } {
  const allocations = new Map<string, bigint>();
  let totalWeight = 0n;
  for (const weight of weights.values()) totalWeight += weight;
  if (pot <= 0n || totalWeight === 0n) return { allocations, remainder: pot > 0n ? pot : 0n };

  let allocated = 0n;
  for (const [owner, weight] of weights) {
    const share = (pot * weight) / totalWeight;
    if (share > 0n) {
      allocations.set(owner, share);
      allocated += share;
    }
  }
  return { allocations, remainder: pot - allocated };
}

/** Splits a list into consecutive chunks of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
