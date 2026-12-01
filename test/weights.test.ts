import assert from "node:assert/strict";
import { test } from "node:test";
import { allocate, chunk, computeWeights } from "../src/weights.ts";
import type { Snapshot } from "../src/weights.ts";

const snap = (entries: Record<string, bigint>): Snapshot => new Map(Object.entries(entries));

test("weights are time-weighted across snapshots", () => {
  const weights = computeWeights(
    [snap({ alice: 100n, bob: 100n }), snap({ alice: 100n }), snap({ alice: 100n }), snap({ alice: 100n })],
    0n,
    new Set(),
  );
  assert.equal(weights.get("alice"), 400n);
  assert.equal(weights.get("bob"), 100n);
});

test("a wallet that buys just before the last snapshot earns a fraction", () => {
  const snapshots = [snap({ holder: 1000n }), snap({ holder: 1000n }), snap({ holder: 1000n }), snap({ holder: 1000n, sniper: 1000n })];
  const { allocations } = allocate(5000n, computeWeights(snapshots, 0n, new Set()));
  assert.equal(allocations.get("holder"), 4000n);
  assert.equal(allocations.get("sniper"), 1000n);
});

test("wallets below the average minimum balance are not eligible", () => {
  const weights = computeWeights([snap({ whale: 500n, dust: 9n }), snap({ whale: 500n, dust: 11n })], 10n, new Set());
  assert.equal(weights.has("whale"), true);
  assert.equal(weights.has("dust"), true); // average exactly 10
  const strict = computeWeights([snap({ dust: 9n }), snap({ dust: 10n })], 10n, new Set());
  assert.equal(strict.has("dust"), false);
});

test("excluded wallets and zero balances get no weight", () => {
  const weights = computeWeights([snap({ pool: 900n, alice: 100n, empty: 0n })], 0n, new Set(["pool"]));
  assert.deepEqual([...weights.keys()], ["alice"]);
});

test("no snapshots means no weights", () => {
  assert.equal(computeWeights([], 0n, new Set()).size, 0);
});

test("allocations plus remainder always equal the pot", () => {
  const weights = new Map([["a", 1n], ["b", 1n], ["c", 1n]]);
  const { allocations, remainder } = allocate(100n, weights);
  const total = [...allocations.values()].reduce((sum, v) => sum + v, 0n);
  assert.equal(total, 99n);
  assert.equal(remainder, 1n);
  assert.equal(total + remainder, 100n);
});

test("allocation is exact with realistic lamport and token magnitudes", () => {
  // 1B supply with 6 decimals, 12.345678901 SOL pot
  const weights = new Map([["a", 600_000_000_000_000n], ["b", 300_000_000_000_000n], ["c", 100_000_000_000_000n]]);
  const pot = 12_345_678_901n;
  const { allocations, remainder } = allocate(pot, weights);
  assert.equal(allocations.get("a"), 7_407_407_340n);
  assert.equal(allocations.get("b"), 3_703_703_670n);
  assert.equal(allocations.get("c"), 1_234_567_890n);
  assert.equal(remainder, 1n);
});

test("empty pot or no weights allocates nothing", () => {
  assert.equal(allocate(0n, new Map([["a", 1n]])).allocations.size, 0);
  const result = allocate(500n, new Map());
  assert.equal(result.allocations.size, 0);
  assert.equal(result.remainder, 500n);
});

test("zero shares are dropped instead of stored", () => {
  const { allocations, remainder } = allocate(1n, new Map([["a", 1n], ["b", 1n]]));
  assert.equal(allocations.size, 0);
  assert.equal(remainder, 1n);
});

test("chunk splits into consecutive groups", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 3), []);
});
