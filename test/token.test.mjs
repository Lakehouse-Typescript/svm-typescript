import test from "node:test";
import assert from "node:assert/strict";
import {
  SVM,
  publicKey,
  createAccount,
  associatedTokenAddress,
  ASSOCIATED_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  findProgramAddress,
  createProgramAddress,
} from "../dist/index.js";
import { key } from "./helpers.mjs";
const payer = key(1),
  mint = key(2),
  owner = key(3);
test("program address determinism, bump and seed bounds", () => {
  const seeds = [publicKey(payer), publicKey(TOKEN_PROGRAM), publicKey(mint)];
  const [key, bump] = findProgramAddress(seeds, ASSOCIATED_TOKEN_PROGRAM);
  assert.equal(
    key,
    createProgramAddress(
      [...seeds, Uint8Array.of(bump)],
      ASSOCIATED_TOKEN_PROGRAM,
    ),
  );
  assert.equal(key, associatedTokenAddress(payer, mint));
  assert.throws(() => findProgramAddress([new Uint8Array(33)], mint), {
    code: "MaxSeedLengthExceeded",
  });
});
for (const token of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM])
  test("compiled token lifecycle " + token, () => {
    const s = new SVM();
    s.airdrop(payer, 100000000n);
    const send = (instructions, signers = [payer]) =>
      s.sendTransaction({ feePayer: payer, signers, instructions });
    const mintIx = {
      programAddress: token,
      accounts: [{ address: mint, role: 1 }],
      data: Uint8Array.of(20, 6, ...publicKey(payer), 0),
    };
    const init = send(
      [
        createAccount(
          payer,
          mint,
          s.minimumBalanceForRentExemption(82),
          82,
          token,
        ),
        mintIx,
      ],
      [payer, mint],
    );
    assert.equal(init.ok, true, init.error?.message);
    const ata = (wallet) => associatedTokenAddress(wallet, mint, token);
    function create(wallet) {
      return {
        programAddress: ASSOCIATED_TOKEN_PROGRAM,
        accounts: [payer, ata(wallet), wallet, mint, SYSTEM_PROGRAM, token].map(
          (address, i) => ({ address, role: [3, 1, 0, 0, 0, 0][i] }),
        ),
        data: Uint8Array.of(1),
      };
    }
    const first = send([create(payer)]);
    assert.equal(first.ok, true, first.error?.message);
    assert.equal(first.innerInstructions.length, 4);
    assert.equal(
      first.innerInstructions[1].instruction.programAddress,
      SYSTEM_PROGRAM,
    );
    assert.ok(
      first.logs.some((line) => line.startsWith("Program return: " + token)),
    );
    assert.equal(send([create(payer)]).innerInstructions.length, 0);
    assert.equal(send([create(owner)]).ok, true);
    const amount = (wallet) =>
      Buffer.from(s.getAccount(ata(wallet)).data).readBigUInt64LE(64);
    function op(tag, from, dest, n) {
      const data = Buffer.alloc(9);
      data[0] = tag;
      data.writeBigUInt64LE(n, 1);
      return {
        programAddress: token,
        accounts: [from, dest, payer].map((address, i) => ({
          address,
          role: i === 2 ? 2 : 1,
        })),
        data,
      };
    }
    const mintTo = (n) => op(7, mint, ata(payer), n);
    const transfer = (n) => op(3, ata(payer), ata(owner), n);
    assert.equal(send([mintTo(100n), transfer(35n)]).ok, true);
    assert.equal(amount(payer), 65n);
    assert.equal(amount(owner), 35n);
    const bad = send([mintTo(5n), transfer(100n)]);
    assert.equal(bad.error.code, "Custom");
    assert.equal(bad.error.customCode, 1n);
    assert.equal(amount(payer), 65n);
    assert.equal(amount(owner), 35n);
    assert.equal(
      Buffer.from(s.getAccount(mint).data).readBigUInt64LE(36),
      100n,
    );
    const wrong = create(key(5));
    wrong.accounts[1].address = key(8);
    assert.equal(send([wrong]).ok, false);
    assert.equal(s.getAccount(key(8)), undefined);
  });
