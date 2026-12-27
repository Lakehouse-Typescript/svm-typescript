import test from "node:test";
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  SVM,
  ED25519_PROGRAM,
  SECP256R1_PROGRAM,
  SECP256K1_PROGRAM,
  MEMO_PROGRAM,
} from "../dist/index.js";
import { key } from "./helpers.mjs";
const secret = Buffer.alloc(32, 11),
  message = Buffer.from("local verification"),
  payer = key(1);
function signatureIx(programAddress) {
  if (programAddress === SECP256K1_PROGRAM) {
    const signature = secp256k1.sign(keccak_256(message), secret, {
      prehash: false,
      format: "recovered",
    });
    const eth = keccak_256(
      secp256k1.getPublicKey(secret, false).subarray(1),
    ).subarray(12);
    const data = Buffer.from([
      1,
      32,
      0,
      0,
      12,
      0,
      0,
      97,
      0,
      message.length,
      0,
      0,
      ...eth,
      ...signature.subarray(1),
      signature[0],
      ...message,
    ]);
    return { programAddress, data };
  }
  const scheme = programAddress === ED25519_PROGRAM ? ed25519 : p256;
  const pub = scheme.getPublicKey(secret);
  const signature = scheme.sign(message, secret);
  const header = Buffer.alloc(16);
  header[0] = 1;
  const fields = [
    16 + pub.length,
    65535,
    16,
    65535,
    80 + pub.length,
    message.length,
    65535,
  ];
  fields.forEach((n, i) => header.writeUInt16LE(n, 2 + i * 2));
  return {
    programAddress,
    data: Buffer.concat([header, pub, signature, message]),
  };
}
for (const program of [ED25519_PROGRAM, SECP256R1_PROGRAM, SECP256K1_PROGRAM]) {
  test("signature verification " + program, () => {
    const bank = new SVM();
    bank.airdrop(payer, 1000000n);
    const ix = signatureIx(program);
    const tx = { feePayer: payer, signers: [payer], instructions: [ix] };
    const r = bank.sendTransaction(tx);
    assert.equal(r.ok, true, r.error?.message);
    assert.equal(r.fee, 10000n);
    ix.data[ix.data.length - 1] ^= 1;
    assert.equal(bank.simulateTransaction(tx).error.code, "InvalidSignature");
    ix.data = ix.data.subarray(0, 10);
    assert.equal(
      bank.simulateTransaction(tx).error.code,
      "InvalidInstructionData",
    );
  });
}
test("ed25519 message references a separate memo instruction", () => {
  const ix = signatureIx(ED25519_PROGRAM);
  ix.data.writeUInt16LE(0, 10);
  ix.data.writeUInt16LE(1, 14);
  ix.data = ix.data.subarray(0, 112);
  const instructions = [ix, { programAddress: MEMO_PROGRAM, data: message }];
  const s = new SVM();
  assert.equal(s.simulateTransaction({ instructions }).ok, true);
  ix.data.writeUInt16LE(2, 14);
  assert.equal(
    s.simulateTransaction({ instructions }).error.code,
    "InvalidDataOffsets",
  );
});
