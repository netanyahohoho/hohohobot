# The $HOHOHO rewards bot

NetanyaHo-Ho-Ho ($HOHOHO) shares its pump.fun creator fees by a split that is locked on Solana: 50% to a charity's donate.gg escrow, 30% to holders, 10% to game prizes, 10% to clipping rewards. This program is the 30%. Its wallet is the holders' line of that split, and every hour it pays what the wallet has received to the wallets that hold the coin, in SOL.

Every payment it makes is a transfer from its wallet, public on Solana. This folder is the whole program.

## What it does each hour

1. **Asks pump.fun to pay the split out.** Anyone may; it costs a network fee. One transaction sends each of the four lines its share.
2. **Reads every holder's balance five times,** at a random moment in each fifth of the hour. A wallet's weight is its balance added up over the five readings, so a wallet that held for one reading earns a fifth of one that held all hour.
3. **Divides the wallet's new SOL** between the wallets whose average balance was at least 100,000 tokens, in proportion to weight. Each share is rounded down to the lamport; what rounding leaves stays in the wallet for the next hour. 0.02 SOL is kept back for network fees, and while the new SOL is under a set minimum (`MIN_POT_LAMPORTS`, 0.05 SOL unless set otherwise) nothing is divided: it waits for the next hour.
4. **Pays every wallet owed at least 0.002 SOL,** up to 18 transfers in a transaction. A smaller amount stays owed and is added to next hour's.

## Who is not paid

- **Addresses that are not people's wallets:** the bonding curve, the PumpSwap pool and token locks (program-derived addresses), programs, and Solana's own addresses, such as the System Program's, where tokens are sent to be burned. `src/snapshot.ts` lists them.
- **The project's own wallets:** this one, the charity's escrow, the game-prize and clipping wallets, and those in `EXCLUDED_WALLETS` (the deployer and the giveaway wallet).
- **A wallet Solana refuses SOL for.** Each batch is rehearsed before it is sent. If Solana says one address cannot receive SOL, that address is blocked, the rest of its batch is paid, and it earns nothing from then on.

## How it avoids paying twice

`src/ledger.ts` is a SQLite file with three states for every lamport: owed to a wallet; in a signed transaction whose signature is written down before it is sent; confirmed on Solana. After a crash or a lost connection the bot asks Solana about each signature it wrote down. One that landed is confirmed. One that can no longer land (Solana is past its last valid block and has no record of it) goes back to owed. Until every one is settled, it sends nothing new.

## The file the site reads

After each hour it writes `status.json`: SOL paid to holders, SOL still owed, how many wallets, and what each distribution it started sent to the four lines, with every transaction's signature. Anyone can trigger a distribution, so the four totals are what this bot's own distributions sent: at least that much reached each line. `src/status.ts` defines the file.

## Running it

It needs Node 24 or later, a Solana RPC provider that answers `getProgramAccounts` (public endpoints refuse it), and the wallet's key file, kept outside this folder.

Copy `.env.example` to `.env` and fill it in (every setting is explained there), then:

```
npm ci
npm test                    32 tests of the sums, the ledger and the payouts
npm run dry-run             one reading and one division, printed: nothing is stored or sent
npm start                   runs until stopped, one cycle an hour
```

A dry run needs no key: set `DISTRIBUTOR_ADDRESS` to the wallet's address and it shows what each holder would be credited.

## Checking it yourself

- The split: the coin's fee-sharing account on Solana names the four lines and their shares. pump.fun lets a coin's creator set them a single time, and that was done at launch.
- The payouts: the bot sends SOL to holders and to nobody else, and each hour's payouts are in `status.json` with their signatures.
- The sums: `src/weights.ts` is the whole of the arithmetic, about sixty lines, with its tests in `test/weights.test.ts`.
