import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  SVM,
  publicKey,
  syscallId,
  INSTRUCTIONS_SYSVAR,
  CLOCK_SYSVAR,
  RENT_SYSVAR,
  EPOCH_SCHEDULE_SYSVAR,
  LAST_RESTART_SLOT_SYSVAR,
  NATIVE_MINT,
  NATIVE_MINT_2022,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  MEMO_PROGRAM,
} from "../dist/index.js";
import { key, code, mov, exit } from "./helpers.mjs";
const program = key(1);
const call = (name) => [0x85, 0, 0, syscallId(name)];
const reg = (a, b) => [0xbf, a, b];
const add = (r, n) => [0x07, r, 0, n];
const stack = (r, n) => [reg(r, 10), add(r, -n)];
const ret = (size) => [mov(2, size), call("sol_set_return_data"), exit];
function run(words, data = [], accounts = [], before = []) {
  const s = new SVM();
  s.addRawProgram(program, code(...words));
  const r = s.simulateTransaction({
    instructions: [
      ...before,
      { programAddress: program, data: Buffer.from(data), accounts },
    ],
  });
  assert.equal(r.ok, true, r.error?.message);
  return r;
}
test("hash slices through the Solana ABI", () => {
  const payload = Buffer.from("abc");
  for (const [name, expected] of [
    ["sol_sha256", createHash("sha256").update(payload).digest("hex")],
    [
      "sol_keccak256",
      "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
    ],
    [
      "sol_blake3",
      "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85",
    ],
  ]) {
    const r = run(
      [
        [0x7b, 10, 2, 0, -16],
        [0x7b, 10, 3, 0, -8],
        ...stack(1, 16),
        mov(2, 1),
        ...stack(3, 48),
        call(name),
        ...stack(1, 48),
        ...ret(32),
      ],
      payload,
    );
    assert.equal(Buffer.from(r.returnData.data).toString("hex"), expected);
  }
});
test("heap allocation and overlapping memmove", () => {
  const r = run([
    mov(1, 8),
    mov(2, 0),
    call("sol_alloc_free_"),
    reg(6, 0),
    reg(1, 6),
    mov(2, 7),
    mov(3, 3),
    call("sol_memset_"),
    reg(1, 6),
    add(1, 1),
    reg(2, 6),
    mov(3, 4),
    call("sol_memmove_"),
    reg(1, 6),
    ...ret(5),
  ]);
  assert.deepEqual([...r.returnData.data], [7, 7, 7, 7, 0]);
});
test("log data uses base64 fields", () => {
  const r = run(
    [
      [0x7b, 10, 2, 0, -16],
      [0x7b, 10, 3, 0, -8],
      ...stack(1, 16),
      mov(2, 1),
      call("sol_log_data"),
      exit,
    ],
    [1, 2, 3],
  );
  assert.ok(r.logs.includes("Program data: AQID"));
});
test("packed sysvars and direct syscalls", () => {
  const s = new SVM();
  for (const [id, size] of [
    [CLOCK_SYSVAR, 40],
    [RENT_SYSVAR, 17],
    [LAST_RESTART_SLOT_SYSVAR, 8],
    [EPOCH_SCHEDULE_SYSVAR, 33],
  ]) {
    const a = s.getAccount(id);
    assert.equal(a.data.length, size);
    const r = run(
      [
        reg(1, 2),
        ...stack(2, 64),
        mov(3, 0),
        mov(4, size),
        call("sol_get_sysvar"),
        ...stack(1, 64),
        ...ret(size),
      ],
      publicKey(id),
    );
    assert.deepEqual(r.returnData.data, a.data);
  }
});
test("instructions sysvar includes the current top level index", () => {
  const r = run(
    [[0x79, 2, 1, 0, 88], [0x0f, 1, 2], add(1, 94), ...ret(2)],
    [],
    [{ address: INSTRUCTIONS_SYSVAR }],
    [{ programAddress: MEMO_PROGRAM, data: Buffer.from("first") }],
  );
  assert.deepEqual([...r.returnData.data], [1, 0]);
});
test("a program can read its previous sibling", () => {
  const r = run(
    [
      mov(1, 0),
      ...stack(2, 16),
      [0x7a, 2, 0, 5],
      [0x7a, 2, 0, 0, 8],
      ...stack(3, 48),
      ...stack(4, 56),
      mov(5, 0),
      call("sol_get_processed_sibling_instruction"),
      ...stack(1, 56),
      ...ret(5),
    ],
    [],
    [],
    [{ programAddress: MEMO_PROGRAM, data: Buffer.from("hello") }],
  );
  assert.equal(Buffer.from(r.returnData.data).toString(), "hello");
});
test("direct account pointers preserve duplicate positions", () => {
  const r = run(
    [[0x79, 1, 4, 0, 8], add(1, 8), ...ret(32)],
    [],
    [{ address: key(5) }, { address: key(5) }],
  );
  assert.deepEqual(r.returnData.data, publicKey(key(5)));
});
test("optional native mints belong to their token programs", () => {
  const s = new SVM();
  s.addNativeMints();
  for (const [id, owner] of [
    [NATIVE_MINT, TOKEN_PROGRAM],
    [NATIVE_MINT_2022, TOKEN_2022_PROGRAM],
  ]) {
    const a = s.getAccount(id);
    assert.equal(a.owner, owner);
    assert.equal(a.lamports, s.minimumBalanceForRentExemption(82));
    assert.deepEqual([...a.data.slice(44, 46)], [9, 1]);
  }
});

test("remaining units and stack height include syscall charges", () => {
  const r = run([
    call("sol_get_stack_height"),
    [0x7b, 10, 0, 0, -16],
    call("sol_remaining_compute_units"),
    [0x7b, 10, 0, 0, -8],
    ...stack(1, 16),
    ...ret(16),
  ]);
  const result = Buffer.from(r.returnData.data);
  assert.equal(result.readBigUInt64LE(), 1n);
  assert.equal(result.readBigUInt64LE(8), 199797n);
});
test("sibling metadata query returns account count and signer flags", () => {
  const payer = key(6),
    s = new SVM();
  const query = [
    mov(1, 0),
    ...stack(2, 16),
    ...stack(3, 48),
    ...stack(4, 64),
    ...stack(5, 104),
    call("sol_get_processed_sibling_instruction"),
  ];
  s.addRawProgram(
    program,
    code(...query, ...query, ...stack(1, 104), ...ret(34)),
  );
  const r = s.sendTransaction({
    signers: [payer],
    instructions: [
      {
        programAddress: MEMO_PROGRAM,
        data: Buffer.from("memo"),
        accounts: [{ address: payer, role: 2 }],
      },
      { programAddress: program },
    ],
  });
  assert.equal(r.ok, true, r.error?.message);
  assert.deepEqual([...r.returnData.data], [...publicKey(payer), 1, 0]);
});
test("panic diagnostics include source location", () => {
  const s = new SVM();
  s.addRawProgram(
    program,
    code(reg(1, 2), mov(2, 4), mov(3, 12), mov(4, 3), call("sol_panic_"), exit),
  );
  const r = s.simulateTransaction({
    instructions: [{ programAddress: program, data: Buffer.from("a.rs") }],
  });
  assert.equal(r.error.code, "ProgramFailedToComplete");
  assert.match(r.error.message, /a.rs:12:3/);
});
test("secp256k1 recovery syscall matches the signing key", async () => {
  const { secp256k1 } = await import("@noble/curves/secp256k1.js");
  const secret = Buffer.alloc(32, 23),
    digest = Buffer.alloc(32, 11);
  const sig = secp256k1.sign(digest, secret, {
    prehash: false,
    format: "recovered",
  });
  const recover = [
    reg(1, 2),
    reg(3, 2),
    add(3, 32),
    mov(2, sig[0]),
    ...stack(4, 64),
    call("sol_secp256k1_recover"),
  ];
  const r = run(
    [...recover, ...stack(1, 64), ...ret(64)],
    [...digest, ...sig.subarray(1)],
  );
  assert.deepEqual(
    r.returnData.data,
    secp256k1.getPublicKey(secret, false).subarray(1),
  );
  for (const id of [0, 4]) {
    recover[3] = mov(2, id);
    const err = run(
      [...recover, [0x7b, 10, 0, 0, -8], ...stack(1, 8), ...ret(8)],
      Buffer.alloc(96),
    );
    assert.equal(err.returnData.data[0], id === 4 ? 2 : 3);
  }
});
