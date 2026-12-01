import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/ledger.ts";

const fresh = () => new Ledger(":memory:");

test("credits accumulate across cycles", () => {
  const ledger = fresh();
  ledger.creditCycle(300n, new Map([["a", 100n], ["b", 200n]]));
  ledger.creditCycle(50n, new Map([["a", 50n]]));
  assert.deepEqual(ledger.due(1n), [{ wallet: "a", lamports: 150n }, { wallet: "b", lamports: 200n }]);
  assert.equal(ledger.liabilities(), 350n);
});

test("amounts below the payout threshold keep accruing", () => {
  const ledger = fresh();
  ledger.creditCycle(60n, new Map([["small", 60n]]));
  assert.deepEqual(ledger.due(100n), []);
  ledger.creditCycle(60n, new Map([["small", 60n]]));
  assert.deepEqual(ledger.due(100n), [{ wallet: "small", lamports: 120n }]);
});

test("a signed batch is no longer due but still a liability", () => {
  const ledger = fresh();
  ledger.creditCycle(300n, new Map([["a", 100n], ["b", 200n]]));
  ledger.openBatch(ledger.due(1n), "sig1", 1000);
  assert.deepEqual(ledger.due(1n), []);
  assert.equal(ledger.liabilities(), 300n);
  assert.equal(ledger.signedBatches().length, 1);
});

test("confirming a batch clears the liability and nobody is paid twice", () => {
  const ledger = fresh();
  ledger.creditCycle(300n, new Map([["a", 100n], ["b", 200n]]));
  const id = ledger.openBatch(ledger.due(1n), "sig1", 1000);
  ledger.confirmBatch(id);
  assert.equal(ledger.liabilities(), 0n);
  assert.deepEqual(ledger.due(1n), []);
  assert.deepEqual(ledger.signedBatches(), []);
  assert.throws(() => ledger.confirmBatch(id));
  assert.throws(() => ledger.expireBatch(id));
  const stats = ledger.stats();
  assert.equal(stats.paidLamports, 300n);
  assert.equal(stats.walletsPaid, 2);
  assert.equal(stats.owedLamports, 0n);
});

test("expiring a batch returns its items to owed exactly once", () => {
  const ledger = fresh();
  ledger.creditCycle(300n, new Map([["a", 100n], ["b", 200n]]));
  const id = ledger.openBatch(ledger.due(1n), "sig1", 1000);
  ledger.creditCycle(10n, new Map([["a", 10n]]));
  ledger.expireBatch(id);
  assert.deepEqual(ledger.due(1n), [{ wallet: "a", lamports: 110n }, { wallet: "b", lamports: 200n }]);
  assert.throws(() => ledger.expireBatch(id));
  assert.equal(ledger.liabilities(), 310n);
  assert.equal(ledger.stats().paidLamports, 0n);
});

test("a batch that exceeds what is owed is rejected and changes nothing", () => {
  const ledger = fresh();
  ledger.creditCycle(100n, new Map([["a", 100n]]));
  assert.throws(() => ledger.openBatch([{ wallet: "a", lamports: 101n }], "sig1", 1000), /exceeds owed/);
  assert.throws(() => ledger.openBatch([{ wallet: "a", lamports: 60n }, { wallet: "a", lamports: 60n }], "sig2", 1000), /exceeds owed/);
  assert.deepEqual(ledger.due(1n), [{ wallet: "a", lamports: 100n }]);
  assert.deepEqual(ledger.signedBatches(), []);
});

test("the same signature cannot open two batches", () => {
  const ledger = fresh();
  ledger.creditCycle(200n, new Map([["a", 200n]]));
  ledger.openBatch([{ wallet: "a", lamports: 100n }], "sig1", 1000);
  assert.throws(() => ledger.openBatch([{ wallet: "a", lamports: 100n }], "sig1", 1000));
  assert.equal(ledger.liabilities(), 200n);
  assert.deepEqual(ledger.due(1n), [{ wallet: "a", lamports: 100n }]);
});

test("credited always equals paid plus owed plus in flight", () => {
  const ledger = fresh();
  ledger.creditCycle(1000n, new Map([["a", 400n], ["b", 350n], ["c", 250n]]));
  const first = ledger.openBatch([{ wallet: "a", lamports: 400n }], "sig1", 1000);
  ledger.confirmBatch(first);
  ledger.openBatch([{ wallet: "b", lamports: 350n }], "sig2", 1000);
  const stats = ledger.stats();
  assert.equal(stats.creditedLamports, 1000n);
  assert.equal(stats.paidLamports + ledger.liabilities(), 1000n);
});
