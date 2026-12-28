# Shielded

A private pool for Bitcoin and Arkade assets on Arkade. Inside the pool, value moves as notes: each spend is proved valid, but nobody learns who paid whom or how much. It runs on Mutinynet only.

## How it works

- The pool is one Arkade VTXO, the head, which holds a supply-1 pool token and a commitment to the pool state. Each listed asset has one reserve VTXO beside it (at most 64).
- A wallet owns notes in a depth-32 Poseidon tree. To spend, the browser proves a spend (one input note) or a join (two input notes), each with two outputs, with Groth16, and reveals only the spent notes' nullifiers.
- The pool forgets in epochs of 128 batches (`SHIELDED_ROLLUP_EPOCH_LEN`, baked into `Dockerfile.dokploy`). Each epoch has its own note tree and spent-note set, and a note spends directly in the epoch it was made in and the one after; a wallet refreshes its notes inside that window. A note that falls out of it is recovered with a one-slot recover batch against the sealed spent-note sets of the epoch it came from and the one after, since it could have been spent directly in either; losing epoch e+1's file therefore also blocks recoveries of epoch e. The operator serves those sets at `/api/rollup/archives`, and `.github/workflows/archive-mirror.yml` mirrors each closed epoch's file to the `rollup-genesis-4-archives` release.
- The operator collects up to ten spends, or ten joins, into a batch and proves the state update. A batch closes as soon as a spend is pending and no batch is in flight; spends that arrive meanwhile share the next. The head's covenant checks every client proof and the batch proof with the Arkade emulator's BN254 opcodes before the pool moves.
- Deposits come from the depositor's Arkade coins, which they sign in a short signing step. Withdrawals pay an Arkade address and must be at least the 330-sat dust.
- Each output note is sealed to its recipient's view key (X25519 and AES-GCM) and published with its batch. A wallet restores from its recovery secret by scanning the published batches.
- A payment spends one note, two notes in one join, or up to three notes as one atomic group. A wallet holding more than eight notes of an asset merges its two smallest in the background.
- One 24-word recovery phrase derives a spend key, a nullifier key and a view key. An address (`shrol2…`) carries the owner hash and the public view key. Two read-only keys can be shared: a view key (`shview2…`) shows the notes a wallet received, and a full viewing key (`shfvk2…`) also shows which of them were spent. Neither can spend or freeze a note.
- Anyone can list an Arkade asset by sending one unit and 330 sats to the pool address; the operator turns it into that asset's reserve.
- The operator renews the head and reserves in fresh batch swaps, eight reserves per swap, 48 hours before they expire.

## Following the pool

The wallet and the operator read indexed transactions by ID with `@arkade-os/spellbook/txid-reader`. Each operation has its own reader. Concurrent wallets keep separate requests and a later check asks the indexer again.

Even without a pending renewal, a fresh batch needs the current head in the index. If that row is missing, the operator keeps admitted spends queued and retries before proving or submitting a batch.

Before saving a renewal, the operator matches the settlement of the old head and carried reserves to the commitment of the new coins. It reads all their outputs from one transaction, checks their order, scripts, sats, asset IDs and amounts, and compares the state packet with the archived head. A missing current head or inconsistent transaction leaves the intent on disk. After a verified renewal or replay advances the archive, recovery can clear the prior intent without looking up the obsolete outpoint.

Both listeners save a failure only for the batch they confirmed. If they miss it, a timeout leaves the saved intent in place. Once a known pool expiry makes renewal due, a retry needs live index rows for the head and the saved reserve chunk. A missing row for a reserve outside that chunk does not block the retry. This relies on arkd rejecting a second claim on a reserved or spent head. Only a fresh registration ID replaces the old ID. The operator skips that chunk for the rest of the renewal pass. New batches and listings wait for recovery. See the [operator recovery checks](docs/DOKPLOY.md#upgrades-and-rollbacks).

Closing the service cancels its renewal streams before it releases the pool lock. Cancellation during the last index read also rejects the renewal result. A settlement can still have occurred. Late responses cannot change the next operator's journal. If arkd accepts an intent but its ID never reaches disk, the successor can encounter reserved inputs until arkd processes the registration and releases them. Proof expiry gives no release deadline. Recovery needs the operator's keys, the journal and an indexer that reports settlement of every carried pool input as well as the replacement transaction.

The operator still signs each renewal and pays its fee. The pool token, private notes, proof keys and covenant leaves are unchanged. Existing archives need no conversion. Keep the journal and the original operator keys. [Disable automatic rollback before upgrading](docs/DOKPLOY.md#upgrades-and-rollbacks). An older build can discard an unresolved renewal. Let a compatible build finish recovery and clear `renewal.json` before any downgrade.

The checked-in package under `vendor/` is the [verified SDK build](https://github.com/arkade-os/ts-sdk/commit/07b40cbb) pinned by the lockfile. Include it in the build context for `npm ci`. The [dedicated vault package](https://github.com/arkade-os/ts-sdk/pull/1411) is the intended home for the reader once published.

To reproduce the archive, use Node 24.22.1, pnpm 10.25.0 and npm 11.19.1 with the SDK commit above. Start with LF line endings and convert only `packages/spellbook/lib/dia.ark` and `packages/spellbook/lib/ocr2.ark` to CRLF, matching the original checkout. Run `pnpm install --frozen-lockfile --ignore-scripts` at the SDK root, then `npm pack` in `packages/spellbook`. Check the result against the lockfile integrity or SHA-256 `ad971104985ad8eaf7a81ac686357a696fcdd47f20e98fb0e10c5921d9d4fbea`. An all-LF checkout also changes the two strings embedded by the text loader.

## Bitcoin on Mutinynet

**Receive → Bitcoin** registers one fresh address with the Mutinynet executor. The wallet shows it only after saving the watch. Use the displayed minimum and send once. The executor can charge up to 100 sats. After confirmation the executor boards the coin without an interactive batch. Open the wallet to forward that coin alone to a dedicated child key and shield it. The pool deposit fee also applies. Keep this device's data until the funds are shielded. The phrase derives the keys, but a new device cannot reconstruct all executor registrations.

**Send** accepts a Bitcoin address or payment link. A Taproot destination uses an intent swap. Review shows the recipient amount, fee, total and expiry. One private note must cover the total. After funding, Activity tracks the swap through confirmation or refund. Keep the saved swap records and reopen the wallet to complete pending work. Other supported Bitcoin addresses use the existing batch exit where a live batch stream is available.

On-chain amounts, timing and addresses are public. The executor can link a deposit to its payout. A solver can correlate its swap with the Bitcoin payment. Tor and the sealed transport isolate requests, but neither hides information disclosed to the services or written on-chain. For a private transfer inside the pool, use the Shielded address.

## Lightning privacy and recovery

The wallet requests Lightning quotes only after **Review**. That action shares the invoice or Lightning address and amount with its payment service. Sending funds the verified HTLC directly from one pool note, including the swap fee; ordinary Arkade coins are never added. Each send refund and receive invoice uses its own HD child key and payout address. Receive and refund payouts return to the pool one coin at a time, signed with that child's key.

A Lightning address remains a permanent alias. The wallet derives its payout keys locally on a dedicated branch (`2/7`) and binds the alias to one Arkade address and claim key at a time; the service never receives a descriptor, extended key, fingerprint or derivation path. The wallet binds a new address after the current one receives a payment, and otherwise once a day. Payers between two rotations share one address, so they and the Arkade operator can link those payments, and the service can link every address it served to the alias. Every address ever bound stays watched. Direct swaps use a separate branch (`2/8`); both branches keep durable counters shared across pools.

Keep browser data while swaps or payouts are pending. The journal saves the exact pool submission before sending it, and keeps uncertain funds reserved across reloads; a timeout or missing status never frees them. Existing swaps retain their original recovery path, with new funding disabled. Rolling back the application must preserve the Lightning journal and swap repositories.

The recovery phrase derives all child keys, but does not reconstruct every direct swap or arbitrarily large unpaid index gap after browser storage is lost. **Recover a Lightning address** scans the `2/7` branch under the current operator settings until 400 consecutive addresses never held a coin, then watches every address up to the last one that did. Outstanding direct swaps also require their stored recovery records. Alias history recovery contacts the service only after explicit enablement or recovery. Keep the page open to shield received payouts.

The pool accepts deposits of at least 330 sats. Direct receive invoices enforce that floor. Alias or direct Arkade payouts below it remain at their individual HD addresses; the wallet reports them and never combines unrelated payouts automatically. Keep their recovery records too.

## Layout

| Path | Contents |
| --- | --- |
| `src/server.ts` | The service: pool, `/api/rollup` and web app on one port |
| `src/rollup/` | Operator, batcher, covenant, prover, renewal, listings and HTTP API |
| `src/stock/` | Arkade network, indexer, journal and signature helpers |
| `packages/protocol/src/rollup/` | Notes, state tree, nullifiers, addresses and the wallet account |
| `app/` | Home page and wallet (`/wallet`) |
| `circuits/rollup/` | Spend, join and batch circuits |
| `rollup-keys/` | `genesis-4.json`, the pinned manifest of the published proving keys |
| `tools/vm/` | Go bridge to the Arkade emulator, and the covenant builder (`-rollup-leaves`) |

## Run locally

Requires Node 24.2 and Go 1.26.9.

```sh
npm ci
npm run vm:build
npm run build
node tools/fetch-rollup-keys.mjs rollup-keys/genesis-4.json https://github.com/arkade-os/shielded/releases/download/rollup-genesis-4-keys .deps/keys
SHIELDED_DATA_DIR=.deps/data SHIELDED_ROLLUP_KEYS=.deps/keys HOST=127.0.0.1 npm run server
```

`fetch-rollup-keys.mjs` keeps each downloaded file only if it matches the manifest pinned in the repo. `npm run native:frontend` uses it to stage the two circuits a payment proves with into the native application's own files, caching them in `.deps/proving`; the web build carries none of them and keeps downloading them from the pool. Without `SHIELDED_ROLLUP_KEYS` the server generates its own development keys instead: that needs the compiled circuits (`npm run circom && npm run rollup:compile:epoch`, then `SHIELDED_ROLLUP_CIRCUITS=circuits/rollup/build`), 6 GiB of memory and a 1.2 GB powers-of-tau download. Then fund the `fundingAddress` from `/api/rollup/status` with at least 2,000 sats to create the pool. The server listens on port 8792; `npm run app` serves the web app with hot reload and proxies `/api` to it.

That same operator wallet keeps paying after genesis. arkd charges each renewal intent 0.2% of **every input** under a day old — the head, each reserve the intent carries, and the wallet's own float coins — and a batch re-creates the head each time, so a renewal of a 6,000-sat head costs 12 sats. A pool with reserves sends one intent per 8 reserves, and each of those intents pays for the head again. Fund the wallet above the 2,000-sat minimum, sized to the head and the reserve count you mean to run — the change returns as a fresh coin, which the next renewal carries along so arkd cannot sweep it. At most 8 of the wallet's coins ride in one intent, largest first, so coins anyone pays to the published address can neither crowd the float out nor grow the intent past arkd's weight limit. A wallet that cannot cover the fee stops the pool renewing, and says so in the `notice` on `/api/rollup/status`.

## Deposit fee

A deposit is free unless the operator turns a fee on. The fee goes to a separate fee wallet, so the server needs only that wallet's address and view key, never its spend key:

- `SHIELDED_DEPOSIT_FEE_ADDRESS`: the fee wallet's `shrol2…` address.
- `SHIELDED_DEPOSIT_FEE_VIEW_KEY`: its `shview2…` view key, which the pool uses to check each deposit's fee note.
- `SHIELDED_DEPOSIT_FEE_SATS` and `SHIELDED_DEPOSIT_FEE_BPS`: the fee is the larger of the fixed sats and the bps share of the deposit, rounded up. Both default to 0.

A deposit whose coins are all payouts this pool made, the payout outputs of its own recorded batches, pays no fee. An asset deposit pays nothing while its BTC carrier sats total 330 or less, and the full fee on that total above it.

The fee can be turned on once this version of the wallet is deployed. Older pages and older versions of the `@arkade-os/shielded` package cannot pay it, so the pool refuses their deposits with a message to reload.

With none of these set the fee is off, and `SHIELDED_DEPOSIT_FEE_SATS=0` and `SHIELDED_DEPOSIT_FEE_BPS=0` alone change nothing. With an address and view key but both numbers 0 it is off too, and the pool logs a warning. Once it is live, `/api/rollup/status` shows `pool.depositFee` as `{fixedSats, bps, address}`; the view key is never served. A fee that is only partly set, or set wrong, blocks the pool instead of running it fee-free, with the reason in `/api/rollup/status` and the log: a SATS or BPS above 0 with no address and view key, an address without a view key or the reverse, an address or view key that does not parse, a view key that is not the address's, a SATS or BPS that is not plain decimal digits, bps above 10000, or any other variable starting `SHIELDED_DEPOSIT_FEE_`, which is a misspelling.

Read [docs/FEE-WALLET.md](docs/FEE-WALLET.md) before setting any of these: it covers creating the fee wallet, running the keeper that merges its fee notes, and turning the fee on and off.

## Proving keys

The proving keys come from a two-phase Groth16 setup.

- **Phase 1** is the Hermez [Perpetual Powers of Tau](https://github.com/privacy-scaling-explorations/perpetualpowersoftau) transcript for 2^20 constraints, `powersOfTau28_hez_final_20.ptau`, pinned by its BLAKE2b-512 in `tools/rollup-setup.mjs`. It is shared with many other projects; nothing here re-runs it.
- **Phase 2** for the genesis 4 epoch circuits is a small testnet ceremony. Its one contribution per circuit, and the public hash of Bitcoin block 972846 that seals them as a random beacon, are listed in `rollup-keys/genesis-4.json`. The keys are sound if at least one contributor discarded their randomness, and with a single contribution per circuit that is the word of whoever made it. The beacon only stops the last contributor from choosing the final key; it adds no secrecy. This is not a production ceremony, so the keys are for Mutinynet tests only.
- **Genesis 3.** Its keys (release `rollup-genesis-3-keys`) were a development-only setup with a single automated contribution and no beacon, and the current build does not use them. That release stays published as the record of that setup, and is never deleted.

To check the published keys, compile the circuits (the build is deterministic) and verify each key against its circuit and the phase-1 transcript:

```sh
npm run circom && npm run rollup:compile:epoch
node tools/fetch-rollup-keys.mjs rollup-keys/genesis-4.json https://github.com/arkade-os/shielded/releases/download/rollup-genesis-4-keys .deps/keys
for c in epoch-spend epoch-join epoch-batch-spend epoch-batch-join epoch-batch-recover; do npx snarkjs zkey verify circuits/rollup/build/$c.r1cs .deps/rollup-ceremony/powersOfTau28_hez_final_20.ptau .deps/keys/$c.zkey; done
```

Fetch the transcript first from `https://circom.info/powersOfTau28_hez_final_20.ptau` into `.deps/rollup-ceremony/`, and check that `b2sum` matches the `PTAU_BLAKE2B512` in `tools/rollup-setup.mjs`. Check the compiled R1CS hashes against `rollup-keys/genesis-4.json` (`npm run rollup:budget:epoch` pins the same hashes); the download tool checks the key-file hashes. `snarkjs zkey verify` checks each key against its circuit and the phase-1 transcript, and prints every contribution hash and the beacon it finds in the key; they should match the manifest.

## If the operator stops

The batch leaf accepts any valid batch, whoever proves it. Mirror the pool while it is up, then prove and submit your own withdrawal without it:

```sh
npm run fallback -- mirror https://shielded.mutinynet.arkade.sh ./pool-mirror
SHIELDED_PHRASE="your 24 words" npm run fallback -- withdraw ./pool-mirror 5000 tark1…
npm run fallback -- publish ./pool-mirror https://shielded.mutinynet.arkade.sh <batch>
```

`withdraw` replays the mirrored batches, checks they reach the head the indexer shows, and proves your spend plus nine zero-value spends and the batch. It then submits the batch to the Arkade emulator. `publish` hands its record to the operator, which checks it against the chain before following. Without the operator nobody can renew the pool head, so the payout expires when the head does; `withdraw` prints that deadline, and the wallet shows it once the operator stops answering. `withdraw` spends a note of the two live epochs; a note older than that is brought back first with `SHIELDED_PHRASE="your 24 words" npm run fallback -- recover ./pool-mirror <epoch>` (BTC notes only, the largest of that epoch per run), using the checked archive of that epoch that `mirror` saved.

This path covers the pool operator stopping, not Arkade itself: the batch still needs the Arkade emulator and operator to accept it. If they are offline, the pool cannot move at all (see [SECURITY.md](SECURITY.md)).

## Test

```sh
npm test
(cd tools/vm && go test ./...)
npm run test:rollup:epoch-witness
```

`npm test` needs the VM binary from `npm run vm:build`; the epoch witness test needs the compiled circuits (`npm run circom && npm run rollup:compile:epoch`).

### Funded renewal on isolated regtest

Run `npm run vm:build` first. Set `SHIELDED_REGTEST_ROOT` to an [arkade-regtest checkout](https://github.com/ArkLabsHQ/arkade-regtest/tree/9a48e981f5f55ce1c023e7904b359b648f5835ad) with a separate project, container prefix and loopback ports in `../.env.regtest`. Start its `ark,emulator` profiles. The test reads `ARKD_PORT`, `EMULATOR_PORT` and `MEMPOOL_WEB_PORT` from that file. Use arkd, signer and wallet v0.9.29, emulator v0.0.10, the default 1% input fee and zero offchain output fee.

Use time-based expiries for this test. The verified profile uses these values in `.env.regtest`.

```dotenv
ARKD_VTXO_TREE_EXPIRY=604672
ARKD_UNILATERAL_EXIT_DELAY=86528
ARKD_PUBLIC_UNILATERAL_EXIT_DELAY=86528
ARKD_CHECKPOINT_EXIT_DELAY=86528
ARKD_BOARDING_EXIT_DELAY=7775744
ARKD_UNROLLED_VTXO_MIN_EXPIRY_MARGIN=1024
```

`npm run test:rollup:renewal` funds a new wallet from that project's regtest faucet and mines six blocks. Run it with no other participants and a minimum of one intent per batch. First the operator closes after arkd accepts a registration but before the reply reaches the journal. The test observes that intent's batch fail without confirmation. Next the active listener confirms its batch, withholds nonces and saves the observed failure for restart. A third registration stops after saving the ID. Recovery confirms that batch, then loses sight of the head after the failure. The journal must keep the flush marker. None of the three failed batches charges the operator.

The test holds a real indexer response until the next owner registers a fourth intent. arkd must reject a duplicate claim, and the late response must leave the new journal unchanged. Both service listeners miss the failure, which a separate observer verifies. A wider test renewal window makes the pool due. The test hides a separate reserve worth 99,000 sats and seven units from the retry lookup. Recovery waits the full three minutes, registers the same inputs under a new ID and settles once. The separate reserve must remain unspent and unchanged in the archive.

The test checks the funding checkpoints, 1,000-sat head, 330-sat reserve with ten units, state packet and operator balance change. Hiding the carried reserve's old settlement row must block adoption even with the replacement transaction available. Once that row returns, the test interrupts recovery after saving the replacement head. Restart must clear the old intent even if the old outpoint is unavailable. The test uses the service's renewal journal, a temporary archive and fixture verification keys. It exercises the operator signature and leaves the private note tree untouched. Public service startup still requires Mutinynet. See the [recovery model](spec/tla/README.md#pool-renewal).

## Deploy

See [docs/DOKPLOY.md](docs/DOKPLOY.md). Read [SECURITY.md](SECURITY.md) first: this is unaudited test software.
