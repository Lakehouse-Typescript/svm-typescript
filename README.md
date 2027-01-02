# SVM TypeScript - Simulate Solana transactions and trace sBPF programs

Simulate a Solana transaction in Node.js and inspect the fee, logs and balances before applying it to an in-memory bank. For a closer look at program execution, load a compiled ELF file and trace its sBPF instructions.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/svm-typescript/blob/main/FEATURES.md) · [Solana runtime guide](GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

Run the [transfer](examples/transfer.mjs) and [assembly](examples/sum.s) examples from the repository root.

```sh
npm ci
npm run build
node examples/transfer.mjs
node dist/cli.js simulate examples/transfer.json
node dist/cli.js assemble examples/sum.s | node dist/cli.js run - --raw
```

The transfer credits 1,000,000 lamports and charges a 5,000-lamport fee. The assembly example adds the integers from 1 through 10 and returns 55 in register zero.

## Simulate a transfer

The payer starts with 10,000,000 lamports. This local test uses trusted signer addresses so you can compare the preview with the committed transfer.

```ts
import { SVM, address, transfer } from "svm-typescript";

const svm = new SVM();
const payer = address(new Uint8Array(32).fill(1));
const recipient = address(new Uint8Array(32).fill(2));
svm.airdrop(payer, 10_000_000n);

const transaction = {
  feePayer: payer,
  signers: [payer],
  instructions: [transfer(payer, recipient, 1_000_000n)],
};

const preview = svm.simulateTransaction(transaction);
if (!preview.ok) throw preview.error;
console.log(preview.postAccounts.get(recipient)?.lamports); // 1000000n
console.log(svm.getBalance(recipient)); // 0n

const receipt = svm.sendTransaction(transaction);
if (!receipt.ok) throw receipt.error;
console.log(svm.getBalance(payer)); // 8995000n
```

`simulateTransaction` predicts a recipient balance of `1000000n` while the bank still reports `0n`. Calling `sendTransaction` commits the transfer. The payer has `8995000n` left after the 5,000-lamport fee.

For signed application messages, use [serialized transactions](GUIDE.md#transaction-inputs) so the bank verifies signatures over the original bytes.

## Command line

The package provides `svm-ts`. In a built checkout, run `node dist/cli.js --help` for commands.

Try `node dist/cli.js simulate examples/transfer.json --trace` to follow the sample program. A standalone `--version` identifies the CLI. With `assemble`, the same flag selects the instruction set version.

[Solana Kit](GUIDE.md#use-solana-kit) · [Trace sBPF](GUIDE.md#inspect-sbpf-execution) · [CLI](GUIDE.md#cli) · [Runtime profile](GUIDE.md#runtime-profile)

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/transfer.mjs). Compare the predicted fee with the recipient’s balance of 1,000,000 after the transfer.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `svm-ts`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `svm-ts` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/svm-ts" --version
```
