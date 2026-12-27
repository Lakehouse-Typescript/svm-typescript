import test from "node:test";
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  SVM,
  publicKey,
  address,
  decodeTransaction,
  SYSTEM_PROGRAM,
  LOOKUP_TABLE_PROGRAM,
  transfer,
} from "../dist/index.js";
import { key } from "./helpers.mjs";
const secret = Buffer.alloc(32, 42),
  payer = address(ed25519.getPublicKey(secret)),
  to = key(7),
  table = key(8);
function bank() {
  const s = new SVM();
  s.airdrop(payer, 10000000n);
  s.advanceBlock();
  return s;
}
function wire(s, version, amount = 1000000n) {
  const lookup = version === "lookup";
  const keys = lookup ? [payer, SYSTEM_PROGRAM] : [payer, to, SYSTEM_PROGRAM];
  const data = transfer(payer, to, amount).data;
  const message = Buffer.from([
    ...(version === "legacy" ? [] : [128]),
    1,
    0,
    1,
    keys.length,
    ...keys.flatMap((k) => [...publicKey(k)]),
    ...publicKey(s.latestBlockhash()),
    1,
    keys.length - 1,
    2,
    0,
    lookup ? 2 : 1,
    data.length,
    ...data,
    ...(lookup ? [1, ...publicKey(table), 1, 0, 0] : version === 0 ? [0] : []),
  ]);
  return Buffer.concat([Buffer.of(1), ed25519.sign(message, secret), message]);
}
for (const version of ["legacy", 0, "lookup"])
  test("signed message " + version, () => {
    const s = bank(),
      bytes = wire(s, version);
    if (version === "lookup") {
      assert.equal(
        s.sendTransaction(bytes).error.code,
        "AddressLookupTableNotFound",
      );
      const data = Buffer.alloc(88);
      data.writeUInt32LE(1);
      data.writeBigUInt64LE(2n ** 64n - 1n, 4);
      data.set(publicKey(to), 56);
      s.setAccount(table, {
        owner: LOOKUP_TABLE_PROGRAM,
        lamports: 1000000n,
        data,
      });
    }
    const decoded = decodeTransaction(bytes, {
      lookup: (k) => s.getAccount(k),
    });
    assert.equal(decoded.version, version === "legacy" ? "legacy" : 0);
    assert.equal(decoded.instructions[0].accounts[1].address, to);
    assert.equal(s.simulateTransaction(bytes).ok, true);
    const r = s.sendTransaction(bytes);
    assert.equal(r.ok, true);
    assert.equal(r.fee, 5000n);
    assert.equal(r.signature, decoded.signature);
    assert.equal(s.getBalance(to), 1000000n);
    assert.equal(s.sendTransaction(bytes).error.code, "AlreadyProcessed");
    assert.equal(
      s.fork().sendTransaction(bytes).error.code,
      "AlreadyProcessed",
    );
    assert.equal(s.getBalance(payer), 8995000n);
  });
test("invalid signature and expired lifetime leave replay state and balances intact", () => {
  const s = bank(),
    bytes = wire(s, 0);
  bytes[10] ^= 1;
  assert.equal(s.sendTransaction(bytes).error.code, "SignatureFailure");
  bytes[10] ^= 1;
  s.advanceBlock(151n);
  assert.equal(s.sendTransaction(bytes).error.code, "BlockhashNotFound");
  assert.equal(s.getBalance(payer), 10000000n);
});
test("failed signed instruction is recorded exactly once", () => {
  const s = bank(),
    bytes = wire(s, 0, 11000000n);
  assert.equal(s.sendTransaction(bytes).error.code, "InsufficientFunds");
  assert.equal(s.sendTransaction(bytes).error.code, "AlreadyProcessed");
  assert.equal(s.getBalance(payer), 9995000n);
});
test("strict wire framing", () => {
  const bytes = wire(bank(), 0);
  for (const [wire, code] of [
    [Buffer.alloc(1233), "TransactionTooLarge"],
    [Buffer.of(128, 0), "InvalidShortVec"],
    [Buffer.of(128, 128, 4), "InvalidShortVec"],
    [Buffer.of(0, 129), "UnsupportedTransactionVersion"],
    [Buffer.concat([bytes, Buffer.of(0)]), "TrailingTransactionData"],
    [bytes.subarray(0, -1), "InvalidTransaction"],
  ])
    assert.throws(() => decodeTransaction(wire, { verifySignatures: false }), {
      code,
    });
});
