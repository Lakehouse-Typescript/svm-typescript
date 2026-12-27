// Local reference check. Install the optional comparison packages outside this project.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SVM,
  address,
  transfer,
  createAccount,
  MEMO_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  associatedTokenAddress,
  publicKey,
} from "../dist/index.js";
const load = createRequire(resolve(process.argv[2] ?? ".", "package.json"));
const { LiteSVM, TransactionMetadata } = load("litesvm");
const kit = load("@solana/kit");
const signer = (n) =>
  kit.createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(n));
const payer = await signer(1);
let mint = await signer(2);
const s = new SVM();
const ref = new LiteSVM();
const key = (n) => address(Buffer.alloc(32, n));
const program = key(3),
  counter = key(4);
for (const bank of [ref, s]) bank.airdrop(payer.address, 1000000000n);
ref.setAccount({
  address: counter,
  lamports: 1000000n,
  data: new Uint8Array(4),
  programAddress: program,
  executable: false,
  space: 4n,
});
s.setAccount(counter, {
  owner: program,
  lamports: 1000000n,
  data: new Uint8Array(4),
});
for (const [id, file] of [
  [program, "test/fixtures/counter.so"],
  [key(5), "test/fixtures/spl_example_logging.so"],
  [key(6), "test/fixtures/litesvm_clock_example.so"],
  [TOKEN_PROGRAM, "programs/spl_token-3.5.0.so"],
  [TOKEN_2022_PROGRAM, "programs/spl_token_2022-11.0.0.so"],
  [ASSOCIATED_TOKEN_PROGRAM, "programs/spl_associated_token_account-1.1.1.so"],
  [MEMO_PROGRAM, "programs/spl_memo-4.0.0.so"],
]) {
  const bytes = readFileSync(file);
  ref.addProgram(id, bytes);
  s.addProgram(id, bytes);
}
async function run(name, instructions, version = 0, success = true) {
  async function signed(blockhash) {
    const message = kit.pipe(
      kit.createTransactionMessage({ version }),
      (tx) => kit.setTransactionMessageFeePayerSigner(payer, tx),
      (tx) =>
        kit.setTransactionMessageLifetimeUsingBlockhash(
          { blockhash, lastValidBlockHeight: 1000n },
          tx,
        ),
      (tx) => kit.appendTransactionMessageInstructions(instructions, tx),
    );
    return kit.signTransactionMessageWithSigners(message);
  }
  const native = ref.sendTransaction(await signed(ref.latestBlockhash()));
  const result = s.sendTransaction(
    kit.getTransactionEncoder().encode(await signed(s.latestBlockhash())),
  );
  assert.equal(
    native instanceof TransactionMetadata,
    success,
    native.toString(),
  );
  assert.equal(result.ok, success, result.error?.message);
  const meta = success ? native : native.meta();
  console.log(name, result.unitsConsumed, Number(meta.computeUnitsConsumed()));
  for (const id of new Set([
    payer.address,
    ...instructions.flatMap(
      (i) => i.accounts?.filter((a) => a.role & 1).map((k) => k.address) ?? [],
    ),
  ])) {
    const a = s.getAccount(id),
      b = ref.getAccount(id);
    assert.equal(!!a, !!b.exists, id);
    if (a) {
      assert.equal(a.lamports, b.lamports, id);
      assert.equal(a.owner, b.programAddress, id);
      assert.deepEqual([...a.data], [...b.data], id);
    }
  }
  assert.deepEqual(result.logs, meta.logs());
  assert.equal(
    result.innerInstructions.length,
    meta.innerInstructions().flat().length,
  );
  assert.equal(result.unitsConsumed, Number(meta.computeUnitsConsumed()));
}
await run(
  "legacy transfer",
  [transfer(payer.address, key(7), 1000000n)],
  "legacy",
);
await run("v0 transfer", [transfer(payer.address, key(8), 1000000n)]);
await run(
  "failed transfer",
  [transfer(payer.address, key(9), 2000000000n)],
  0,
  false,
);
await run("counter", [
  {
    programAddress: program,
    accounts: [{ address: counter, role: 1 }],
    data: Uint8Array.of(0),
  },
]);
await run(
  "invalid counter",
  [
    {
      programAddress: program,
      accounts: [{ address: counter, role: 0 }],
      data: Uint8Array.of(0),
    },
  ],
  0,
  false,
);
await run(
  "bad opcode counter",
  [
    {
      programAddress: program,
      accounts: [{ address: counter, role: 1 }],
      data: Uint8Array.of(99),
    },
  ],
  0,
  true,
);
await run("logging", [
  { programAddress: key(5), accounts: [{ address: counter, role: 0 }] },
]);
await run("clock", [{ programAddress: key(6), data: Uint8Array.of(0) }]);
await run("memo", [
  { programAddress: MEMO_PROGRAM, data: Buffer.from("hello") },
]);
for (const token of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
  const create = createAccount(
    payer.address,
    mint.address,
    s.minimumBalanceForRentExemption(82),
    82,
    token,
  );
  create.accounts[1].signer = mint;
  const ata = associatedTokenAddress(payer.address, mint.address, token);
  await run("mint " + token, [
    create,
    {
      programAddress: token,
      accounts: [{ address: mint.address, role: 1 }],
      data: Uint8Array.of(20, 6, ...publicKey(payer.address), 0),
    },
  ]);
  await run("create ATA", [
    {
      programAddress: ASSOCIATED_TOKEN_PROGRAM,
      accounts: [
        payer.address,
        ata,
        payer.address,
        mint.address,
        SYSTEM_PROGRAM,
        token,
      ].map((address, i) => ({ address, role: [3, 1, 0, 0, 0, 0][i] })),
      data: Uint8Array.of(1),
    },
  ]);
  await run("mint to ATA", [
    {
      programAddress: token,
      accounts: [mint.address, ata, payer.address].map((address, i) => ({
        address,
        role: i === 2 ? 2 : 1,
      })),
      data: Uint8Array.of(7, 100, 0, 0, 0, 0, 0, 0, 0),
    },
  ]);
  mint = await signer(10);
}

const compute = (tag, value) => {
  const data = Buffer.alloc(tag === 3 ? 9 : 5);
  data[0] = tag;
  if (tag === 3) data.writeBigUInt64LE(BigInt(value), 1);
  else data.writeUInt32LE(value, 1);
  return {
    programAddress: "ComputeBudget111111111111111111111111111111",
    data,
  };
};
await run("priority fee", [
  compute(2, 800),
  compute(3, 25000),
  transfer(payer.address, key(11), 1000000n),
]);
const { ed25519 } = await import("@noble/curves/ed25519.js");
const secret = new Uint8Array(32).fill(21);
const message = Buffer.from("verified");
const header = Buffer.from([
  1,
  0,
  48,
  0,
  255,
  255,
  16,
  0,
  255,
  255,
  112,
  0,
  message.length,
  0,
  255,
  255,
]);
const signature = ed25519.sign(message, secret);
const data = Buffer.concat([
  header,
  ed25519.getPublicKey(secret),
  signature,
  message,
]);
await run("ed25519", [
  { programAddress: "Ed25519SigVerify111111111111111111111111111", data },
]);
data[data.length - 1] ^= 1;
await run(
  "failed ed25519",
  [{ programAddress: "Ed25519SigVerify111111111111111111111111111", data }],
  0,
  false,
);
