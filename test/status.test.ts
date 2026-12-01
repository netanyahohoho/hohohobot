import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { balanceDeltas } from "../src/claim.ts";
import { Ledger } from "../src/ledger.ts";
import { buildStatus, writeStatus } from "../src/status.ts";

const source = {
  mint: { toBase58: () => "MINT" },
  distributor: { toBase58: () => "DIST" },
  charityWallet: "CHARITY",
  gamePrizeWallet: "PRIZE",
  clipsWallet: "CLIPS",
};
const now = new Date("2026-12-01T12:00:00.000Z");

test("an empty ledger produces a complete, zeroed status", () => {
  const status = buildStatus(new Ledger(":memory:"), source, null, now);
  assert.deepEqual(status, {
    schemaVersion: 1,
    updatedAt: "2026-12-01T12:00:00.000Z",
    mint: "MINT",
    wallets: { distributor: "DIST", charity: "CHARITY", gamePrize: "PRIZE", clips: "CLIPS" },
    totals: {
      holdersPaidLamports: "0",
      holdersAccruingLamports: "0",
      walletsPaid: 0,
      cycles: 0,
      feeDistributions: 0,
      charityLamports: "0",
      holdersShareLamports: "0",
      gamePrizeLamports: "0",
      clipsLamports: "0",
    },
    lastCycle: null,
    recent: [],
  });
});

test("status reflects payouts, accruals and fee distributions", () => {
  const ledger = new Ledger(":memory:");
  ledger.recordFeeDistribution({ signature: "feeSig1", holdersLamports: 300n, charityLamports: 500n, gamePrizeLamports: 100n, clipsLamports: 100n });
  ledger.recordFeeDistribution({ signature: "feeSig2", holdersLamports: 30n, charityLamports: 50n, gamePrizeLamports: 10n, clipsLamports: 10n });
  ledger.creditCycle(440n, new Map([["a", 300n], ["b", 100n], ["c", 40n]]));
  ledger.confirmBatch(ledger.openBatch([{ wallet: "a", lamports: 300n }, { wallet: "b", lamports: 100n }], "paySig1", 1000));
  ledger.openBatch([{ wallet: "c", lamports: 30n }], "paySig2", 1000); // signed, not confirmed

  const status = buildStatus(ledger, source, { eligibleHolders: 3, snapshots: 5 }, now);
  assert.deepEqual(status.totals, {
    holdersPaidLamports: "400",
    holdersAccruingLamports: "10",
    walletsPaid: 2,
    cycles: 1,
    feeDistributions: 2,
    charityLamports: "550",
    holdersShareLamports: "330",
    gamePrizeLamports: "110",
    clipsLamports: "110",
  });
  assert.deepEqual(status.lastCycle, { eligibleHolders: 3, snapshots: 5 });

  const payouts = status.recent.filter((entry) => entry.type === "holder_payout");
  assert.equal(payouts.length, 1, "unconfirmed batches are not published");
  assert.deepEqual({ ...payouts[0], timestamp: "" }, { type: "holder_payout", timestamp: "", signature: "paySig1", lamports: "400", wallets: 2 });
  assert.equal(status.recent.filter((entry) => entry.type === "fee_distribution").length, 2);
});

test("recording the same fee distribution twice counts it once", () => {
  const ledger = new Ledger(":memory:");
  const distribution = { signature: "feeSig1", holdersLamports: 300n, charityLamports: 500n, gamePrizeLamports: 100n, clipsLamports: 100n };
  ledger.recordFeeDistribution(distribution);
  ledger.recordFeeDistribution(distribution);
  assert.deepEqual(ledger.feeDistributionTotals(), { count: 1, holdersLamports: 300n, charityLamports: 500n, gamePrizeLamports: 100n, clipsLamports: 100n });
});

test("unset recipient wallets are reported as null", () => {
  const status = buildStatus(new Ledger(":memory:"), { ...source, charityWallet: null, gamePrizeWallet: null, clipsWallet: null }, null, now);
  assert.deepEqual(status.wallets, { distributor: "DIST", charity: null, gamePrize: null, clips: null });
});

test("writeStatus writes valid JSON and leaves no temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "status-"));
  try {
    const path = join(dir, "status.json");
    const status = buildStatus(new Ledger(":memory:"), source, null, now);
    writeStatus(path, status);
    writeStatus(path, status); // overwriting an existing file works
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), status);
    assert.deepEqual(readdirSync(dir), ["status.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("balance deltas show what each wallet received", () => {
  const deltas = balanceDeltas(
    ["DIST", "VAULT", "CHARITY", "PRIZE"],
    [1_000_000, 10_000, 0, 50],
    [1_000_000 + 400 - 5000, 9_000, 500, 150],
    5000,
    ["DIST", "CHARITY", "PRIZE", "ABSENT"],
  );
  assert.equal(deltas.get("DIST"), 400n, "fee payer has the network fee added back");
  assert.equal(deltas.get("CHARITY"), 500n);
  assert.equal(deltas.get("PRIZE"), 100n);
  assert.equal(deltas.get("ABSENT"), 0n);
});

test("a wallet that lost SOL in the transaction is reported as 0, not negative", () => {
  const deltas = balanceDeltas(["PAYER", "DIST"], [9000, 1000], [4000, 900], 5000, ["DIST"]);
  assert.equal(deltas.get("DIST"), 0n);
});
