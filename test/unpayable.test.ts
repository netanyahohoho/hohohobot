// A wallet SOL cannot be sent to must never hold up everybody else's payout.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { Ledger } from "../src/ledger.ts";
import { payDue, refusedTransfer, unitsFor } from "../src/payout.ts";
import { NEVER_PAID, isWallet } from "../src/snapshot.ts";
import { computeWeights } from "../src/weights.ts";

const SYSTEM = "11111111111111111111111111111111";
const person = () => Keypair.generate().publicKey;

test("Solana's own addresses are not holders, though several look like ordinary wallets", () => {
  // Every listed address is a real one.
  for (const address of NEVER_PAID) assert.equal(new PublicKey(address).toBase58(), address);
  // The System Program's address (where people "burn" tokens) is on the curve: the old test alone took it for a person.
  assert.ok(PublicKey.isOnCurve(new PublicKey(SYSTEM).toBytes()));
  assert.equal(isWallet(new PublicKey(SYSTEM).toBytes()), false);
  for (const address of ["SysvarRent111111111111111111111111111111111", "SysvarC1ock11111111111111111111111111111111", "Stake11111111111111111111111111111111111111"]) {
    assert.equal(isWallet(new PublicKey(address).toBytes()), false, address);
  }
  // A person's wallet is one; a program-derived address (a pool, a lock) is not.
  assert.equal(isWallet(person().toBytes()), true);
  const [derived] = PublicKey.findProgramAddressSync([Buffer.from("x")], SystemProgram.programId);
  assert.equal(isWallet(derived.toBytes()), false);
});

test("only a refusal about the wallet being paid names it; this wallet being short names nobody", () => {
  assert.equal(refusedTransfer({ InstructionError: [2, "ReadonlyLamportChange"] }), 0);
  assert.equal(refusedTransfer({ InstructionError: [5, "ExecutableLamportChange"] }), 3);
  // Not enough SOL in the bot's own wallet is reported against a transfer too: nobody is blocked for it.
  assert.equal(refusedTransfer({ InstructionError: [4, { Custom: 1 }] }), null);
  assert.equal(refusedTransfer({ InsufficientFundsForRent: { account_index: 3 } }), null);
  assert.equal(refusedTransfer({ InstructionError: [0, "ReadonlyLamportChange"] }), null, "a compute-budget instruction is not a transfer");
  assert.equal(refusedTransfer("BlockhashNotFound"), null);
  assert.equal(refusedTransfer(null), null);
});

test("a blocked wallet is never due again, keeps what it was credited, and earns nothing more", () => {
  const ledger = new Ledger(":memory:");
  ledger.creditCycle(300n, new Map([["a", 100n], [SYSTEM, 200n]]));
  ledger.block(SYSTEM, "test");
  ledger.block(SYSTEM, "again");
  assert.deepEqual(ledger.due(1n), [{ wallet: "a", lamports: 100n }]);
  assert.equal(ledger.liabilities(), 300n, "what it was credited is still on the books");
  assert.deepEqual([...ledger.blocked()], [SYSTEM]);
  const weights = computeWeights([new Map([["a", 5n], [SYSTEM, 5n]])], 1n, ledger.blocked());
  assert.deepEqual([...weights.keys()], ["a"]);
});

/** A stand-in for Solana: refuses any batch that pays `unpayable`, as the real one does. */
function fakeChain(options: { unpayable?: string; programs?: string[]; short?: boolean } = {}) {
  const sent: Transaction[] = [];
  const rehearsed: number[] = [];
  const transfersOf = (tx: Transaction) => tx.instructions.filter((i) => i.programId.equals(SystemProgram.programId));
  return {
    sent,
    rehearsed,
    transfersOf,
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => (options.programs?.includes(k.toBase58()) ? { executable: true } : null)),
    simulateTransaction: async (tx: Transaction) => {
      const transfers = transfersOf(tx);
      rehearsed.push(transfers.length);
      if (options.short) return { value: { err: { InstructionError: [2, { Custom: 1 }] } } };
      const at = transfers.findIndex((i) => i.keys[1].pubkey.toBase58() === options.unpayable);
      return { value: { err: at < 0 ? null : { InstructionError: [at + 2, "ReadonlyLamportChange"] } } };
    },
    sendRawTransaction: async (raw: Buffer) => {
      sent.push(Transaction.from(raw));
      return "sig";
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
}

test("a burn address among the holders is left out and blocked; everybody else in its batch is paid", async () => {
  const payer = Keypair.generate();
  const people = [person().toBase58(), person().toBase58(), person().toBase58()];
  const ledger = new Ledger(":memory:");
  ledger.creditCycle(10_000_000n, new Map([[SYSTEM, 4_000_000n], ...people.map((p): [string, bigint] => [p, 2_000_000n])]));
  const chain = fakeChain({ unpayable: SYSTEM });
  const lines: string[] = [];
  const paid = await payDue(chain as never, ledger, payer, 1_000_000n, 18, (m) => lines.push(m), 100_000);

  assert.equal(paid, 6_000_000n);
  assert.equal(chain.sent.length, 1);
  assert.deepEqual(chain.transfersOf(chain.sent[0]).map((i) => i.keys[1].pubkey.toBase58()).sort(), [...people].sort());
  assert.deepEqual(chain.rehearsed, [4, 3], "rehearsed with it, then without it");
  assert.deepEqual([...ledger.blocked()], [SYSTEM]);
  assert.ok(lines.some((l) => l.includes(SYSTEM) && l.includes("cannot be sent SOL")));
  // The next cycle does not try it again, and nothing is left unresolved.
  assert.deepEqual(ledger.due(1_000_000n), []);
  assert.equal(ledger.signedBatches().length, 0);
});

test("the bot's own wallet being short blocks nobody: the batch waits, and nothing is sent", async () => {
  const payer = Keypair.generate();
  const ledger = new Ledger(":memory:");
  ledger.creditCycle(4_000_000n, new Map([[person().toBase58(), 2_000_000n], [person().toBase58(), 2_000_000n]]));
  const chain = fakeChain({ short: true });
  assert.equal(await payDue(chain as never, ledger, payer, 1_000_000n, 18, () => {}), 0n);
  assert.equal(chain.sent.length, 0);
  assert.equal(ledger.blocked().size, 0);
  assert.equal(ledger.due(1_000_000n).length, 2, "both are still owed, for the next cycle");
  assert.equal(ledger.signedBatches().length, 0);
});

test("a program that holds tokens is not sent SOL (it would be nobody's)", async () => {
  const payer = Keypair.generate();
  const program = person().toBase58();
  const human = person().toBase58();
  const ledger = new Ledger(":memory:");
  ledger.creditCycle(4_000_000n, new Map([[program, 2_000_000n], [human, 2_000_000n]]));
  const chain = fakeChain({ programs: [program] });
  assert.equal(await payDue(chain as never, ledger, payer, 1_000_000n, 18, () => {}), 2_000_000n);
  assert.deepEqual(chain.transfersOf(chain.sent[0]).map((i) => i.keys[1].pubkey.toBase58()), [human]);
  assert.deepEqual([...ledger.blocked()], [program]);
});

test("a full batch says how much it will compute and still fits one transaction", () => {
  const payer = Keypair.generate();
  assert.equal(unitsFor(18), 7_400);
  for (const n of [18, 20]) {
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: payer.publicKey.toBase58(), lastValidBlockHeight: 1 });
    // The same shape payDue signs: two compute-budget instructions, then n transfers.
    tx.add({ keys: [], programId: new PublicKey("ComputeBudget111111111111111111111111111111"), data: Buffer.alloc(5) });
    tx.add({ keys: [], programId: new PublicKey("ComputeBudget111111111111111111111111111111"), data: Buffer.alloc(9) });
    for (let i = 0; i < n; i++) tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: person(), lamports: 2_000_000 }));
    tx.sign(payer);
    assert.ok(tx.serialize().length <= 1232, `${n} transfers: ${tx.serialize().length} bytes`);
  }
});
