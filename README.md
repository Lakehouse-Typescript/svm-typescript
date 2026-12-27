# SVM TypeScript — Solana programs and transactions

Run Solana programs and transactions locally in Node.js. The TypeScript interpreter loads compiled Solana ELF files, runs raw sBPF instructions, and exposes every instruction and register to a trace callback. An in-memory bank handles accounts, signatures, fees, program calls, simulation, and rollback.

Node.js 22.15+ · [Quick start](#quick-start) · [Simulate a transfer](#simulate-a-transfer) · [CLI](#cli) · [Runtime](#runtime-profile) · [Transfer script](examples/transfer.mjs) · [Input](examples/transfer.json) · [Development](#development) · [License](#license)

## Quick start

From the project directory, install the dependencies and build the package.

```sh
npm ci
npm run build
node examples/transfer.mjs
node dist/cli.js simulate examples/transfer.json
node dist/cli.js assemble examples/sum.s | node dist/cli.js run - --raw
```

The transfer credits 1,000,000 lamports and charges 5,000 lamports. The assembly example sums 1 through 10 and returns 55 in register zero.

To use the package in another project, run `npm pack` here and install the resulting tarball with `npm install /path/to/svm-typescript-0.1.0.tgz`. The package provides ESM, synchronous `require()` on supported Node releases, and TypeScript declarations.

## Simulate a transfer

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

**Choose the transaction input for your workflow.**

- **Trusted local fixtures** use an instruction array and a list of signer addresses. The caller grants these privileges directly. Include the fee payer in `signers` to model fees. Omit the fee payer for isolated program calls. Use fixtures only for inputs you trust.
- **Signed wire transactions** use serialized legacy or v0 bytes. The bank verifies Ed25519 signatures over the original message, checks the recent blockhash, resolves v0 lookup tables, and records processed signatures. Use this path for signed messages from other applications. Populate lookup accounts with `setAccount` and use `latestBlockhash()` when building the message.

Both methods return a receipt with `ok`, `fee`, `unitsConsumed`, `logs`, `innerInstructions`, `postAccounts`, and optional `returnData`. A failed receipt includes `error.code`, a diagnostic, and the instruction index when applicable. A `null` post-account represents a closed account. Simulation leaves the bank and replay history intact. Sending commits successful writes atomically. An execution failure rolls back program writes and retains the fee.

## Use Solana Kit

The public types accept Kit instruction roles and read-only transaction bytes. This example uses the optional `@solana/kit` package.

```ts
import {
  appendTransactionMessageInstructions,
  blockhash,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  address,
} from "@solana/kit";
import { MEMO_PROGRAM, SVM } from "svm-typescript";

const bank = new SVM();
const payer = await generateKeyPairSigner();
bank.airdrop(payer.address, 10_000_000n);
const message = pipe(
  createTransactionMessage({ version: 0 }),
  (tx) => setTransactionMessageFeePayerSigner(payer, tx),
  (tx) =>
    setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: blockhash(bank.latestBlockhash()),
        lastValidBlockHeight: 150n,
      },
      tx,
    ),
  (tx) =>
    appendTransactionMessageInstructions(
      [
        {
          programAddress: address(MEMO_PROGRAM),
          data: new TextEncoder().encode("hello"),
        },
      ],
      tx,
    ),
);
const signed = await signTransactionMessageWithSigners(message);
const receipt = bank.sendTransaction(getTransactionEncoder().encode(signed));
if (!receipt.ok) throw receipt.error;
console.log(receipt.logs);
```

## Load a compiled program

The repository includes a compiled counter example. It takes one writable account with four bytes of little-endian state. The program owns the account. Use your program's own account layout and instruction encoding when loading a different ELF.

```ts
import { readFileSync } from "node:fs";
import { SVM, address } from "svm-typescript";

const bank = new SVM();
const programAddress = address(new Uint8Array(32).fill(3));
const counter = address(new Uint8Array(32).fill(4));
bank.addProgram(programAddress, readFileSync("test/fixtures/counter.so"));
bank.setAccount(counter, {
  owner: programAddress,
  lamports: bank.minimumBalanceForRentExemption(4),
  data: new Uint8Array(4),
});
const result = bank.sendTransaction({
  instructions: [
    {
      programAddress,
      accounts: [{ address: counter, isWritable: true }],
      data: Uint8Array.of(0),
    },
  ],
});
if (!result.ok) throw result.error;
console.log(bank.getAccount(counter)?.data[0]); // 1
```

Account data is copied on input and output. Use `fork()` to explore alternative transactions from one state. Set a clock with `setClock({ unixTimestamp: 50n })`. Use `advanceBlock()` to increment the slot and rotate the blockhash. A local hash stays valid through 150 subsequent blocks. Set epoch and timestamp fields explicitly for time-dependent programs.

## Inspect sBPF execution

```ts
import { assemble, execute } from "svm-typescript";

const text = assemble(`
  mov r0, 6
  mul r0, 7
  exit
`);
const result = execute(text, {
  computeLimit: 100,
  trace({ instruction, registers }) {
    console.log(instruction.pc, instruction.mnemonic, registers[0]);
  },
});
console.log(result.returnValue); // 42n
```

The trace shows the slot, instruction, and value of `r0` **before** each step. The multiplication reads `6n`, and `exit` sees the product.

```text
0 mov64 0n
1 mul64 6n
2 exit 42n
42n
```

`assemble` produces raw instruction bytes. Use `assembleProgram` for a named `entrypoint` following helper functions. Labels resolve to relative branches and calls. A numeric jump offset counts eight-byte slots from the next slot. Most instructions occupy one slot, and `lddw` occupies two.

Keep each register name and numeric literal together. Spaces around commas and offset signs are optional, so `[r10 - 8]` and `[r10-8]` refer to the same address. The assembler also accepts signed decimal and hexadecimal immediates, named syscalls, and `.fill count, value`. Fixed-frame versions translate portable `add64 r10, immediate` frame adjustments to a no-op.

`loadElf` returns a reusable executable. `execute` creates fresh stack, heap, registers and input memory. Register 1 points at the input. Pass a `syscalls` map for standalone execution. Use the bank for Solana account serialization and runtime syscalls. Trace callbacks also receive the number of units charged so far.

## CLI

Both `svm-ts` and `svm-typescript` expose these commands.

| Command                                                         | Output                                                                           |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `svm-ts inspect program.so`                                     | Version, entrypoint, text address, slot count and imported symbols               |
| `svm-ts disassemble program.so`                                 | Instructions by slot with resolved ELF calls                                     |
| `svm-ts assemble source.s --version 3`                          | Binary sBPF text on stdout                                                       |
| `svm-ts run program.bin --raw --input 01 --limit 10000 --trace` | Return value, registers, units and final input, with JSON trace events on stderr |
| `svm-ts simulate examples/transfer.json`                        | Transaction receipt with predicted account values                                |

Use `-` as the file argument for stdin. JSON uses decimal strings for big integers and hex for byte arrays. A simulation fixture can include `programs` mapping program addresses to ELF paths relative to the fixture, `accounts` mapping addresses to starting state, and a `transaction` containing a trusted fixture or signed wire hex. Run fixtures from trusted sources because program paths read local files.

## Runtime profile

| Area              | Implemented behavior                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| sBPF              | Raw v0–v4 instruction sets, legacy ELF relocations, v3/v4 executable segments, integer and memory operations, branches, call frames and instruction metering                   |
| Programs          | System transfers, allocation, assignment, creation and seeded variants, Compute Budget, Ed25519, secp256k1 and secp256r1 verification                                          |
| Bundled ELF files | Memo 4.0.0, Token 3.5.0, Token-2022 11.0.0 and Associated Token Account 1.1.1. Call `addNativeMints()` for wrapped SOL fixtures                                                |
| Program calls     | Aligned account ABI, duplicate references, account growth, owner and balance checks, Rust and C CPI translation, PDA signers, five invocation levels and 64 total instructions |
| Syscalls          | Logs, memory operations, allocation, SHA-256, Keccak-256, BLAKE3, secp256k1 recovery, PDAs, return data, sibling instructions, stack height and remaining units                |
| Sysvars           | Clock, Rent, Epoch Schedule, Last Restart Slot and transaction Instructions                                                                                                    |
| Bank defaults     | 5,000 lamports per signature, rent of 2,575 lamports per byte including 128 bytes of overhead, 32 KiB heap and a 1.4 million unit transaction ceiling                          |

This package targets deterministic local development. Use a matching Agave validator for consensus-sensitive results, cluster feature activation, durable nonces, deployment instructions, stake and vote processing, and programs requiring additional curve, proof or sysvar operations. The interpreter returns structured errors for instructions and syscalls outside this profile. Run unfamiliar binaries in an isolated process with resource limits.

## Development

`npm test` builds and runs the local suite. `npm run verify:package` installs the tarball into a temporary consumer and checks strict TypeScript, ESM, CommonJS, the packaged Memo program and both commands. `sha256sum -c test/fixtures.sha256` checks the binary fixtures. See [NOTICE](NOTICE) for provenance.

Run the optional reference comparisons locally from the project root.

```sh
refs=$(mktemp -d)
npm install --prefix "$refs" litesvm@1.6.5 @solana/kit@8.7.0
node scripts/compare.mjs "$refs"
git clone https://github.com/anza-xyz/sbpf.git "$refs/sbpf"
git -C "$refs/sbpf" checkout a8f6c341b47d7e1ea8561fd6323d61d97c729c53
node scripts/check-assembly.mjs "$refs/sbpf"
```

The LiteSVM comparison signs equivalent messages with each bank's blockhash and compares writable accounts, logs, inner instruction counts and compute use. The assembly check selects literal successful cases with `NO_INPUT` and numeric expectations from the upstream execution suite.

The execution model follows the [Solana transaction format](https://solana.com/docs/core/transactions), [Anza sBPF](https://github.com/anza-xyz/sbpf) and [Agave program runtime](https://github.com/anza-xyz/agave/tree/f38fae587587ac14bff370ee8dd7155e4ebfa56b/program-runtime).

## License

[Apache License 2.0](LICENSE)
