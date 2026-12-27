import test from "node:test";
import assert from "node:assert/strict";
import {
  SVM,
  transfer,
  createAccount,
  SYSTEM_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  MEMO_PROGRAM,
  publicKey,
  syscallId,
  createWithSeed,
} from "../dist/index.js";
import { key, code, mov, exit, fixture } from "./helpers.mjs";
const [payer, to, program, other] = [1, 2, 3, 4].map(key);
function setup() {
  const s = new SVM();
  s.airdrop(payer, 10000000n);
  return s;
}
const tx = (...instructions) => ({
  feePayer: payer,
  signers: [payer],
  instructions,
});
const pay = transfer(payer, to, 1000000n);
const run = (s, ...ix) => s.sendTransaction(tx(...ix));
const instruction = (id, role = 1, data = [0]) => ({
  programAddress: id,
  accounts: [{ address: to, role }],
  data: Buffer.from(data),
});
function budget(op, n) {
  const data = Buffer.alloc(op === 3 ? 9 : 5);
  data[0] = op;
  if (op === 3) data.writeBigUInt64LE(BigInt(n), 1);
  else data.writeUInt32LE(n, 1);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, data };
}
test("simulation, committing, defensive copies and fork isolation", () => {
  const s = setup(),
    fork = s.fork();
  const r = s.simulateTransaction(tx(pay));
  assert.equal(r.ok, true);
  assert.equal(r.fee, 5000n);
  assert.equal(r.postAccounts.get(to).lamports, 1000000n);
  assert.equal(s.getBalance(to), 0n);
  const sent = run(s, pay);
  assert.deepEqual(sent, r);
  sent.postAccounts.get(to).lamports = 0n;
  s.getAccount(to).lamports = 0n;
  assert.equal(s.getBalance(to), 1000000n);
  assert.equal(s.getBalance(payer), 8995000n);
  assert.equal(fork.getBalance(to), 0n);
  assert.equal(fork.getBalance(payer), 10000000n);
});
test("failed instruction rolls back state and charges the payer once", () => {
  const s = setup();
  const r = run(s, pay, transfer(payer, other, 10000000n));
  assert.equal(r.error.code, "InsufficientFunds");
  assert.equal(r.instructionIndex, 1);
  assert.equal(r.fee, 5000n);
  assert.equal(s.getBalance(to), 0n);
  assert.equal(s.getBalance(payer), 9995000n);
  assert.equal(s.getBalance(other), 0n);
});
test("preflight validation preserves balances", () => {
  const s = setup();
  for (const [input, error] of [
    [{ instructions: [pay] }, "MissingRequiredSignature"],
    [tx(budget(2, 345), budget(2, 234)), "DuplicateInstruction"],
    [tx(budget(1, 35000)), "InvalidHeapSize"],
    [tx(budget(4, 1), pay), "MaxLoadedAccountsDataSizeExceeded"],
    [{ ...tx(pay), recentBlockhash: key(8) }, "BlockhashNotFound"],
    [tx(instruction("not an address")), "InvalidAddress"],
  ]) {
    const r = s.sendTransaction(input);
    assert.equal(r.error.code, error);
    assert.equal(r.fee, 0n);
  }
  assert.equal(s.getBalance(payer), 10000000n);
});
test("compute limit includes compute budget instructions and priority fee rounds upward", () => {
  const s = setup();
  const result = run(s, budget(2, 449), budget(3, 1), pay);
  assert.equal(result.error.code, "ComputationalBudgetExceeded");
  assert.equal(result.fee, 5001n);
  assert.equal(result.unitsConsumed, 449);
  assert.equal(s.getBalance(to), 0n);
  const ok = run(s, budget(2, 450), budget(3, 1000000), pay);
  assert.equal(ok.ok, true);
  assert.equal(ok.fee, 5450n);
});
test("enforces rent on new accounts and removes drained accounts", () => {
  const s = setup();
  assert.equal(
    run(s, transfer(payer, to, 1n)).error.code,
    "InsufficientFundsForRent",
  );
  const n = s.getBalance(payer) - 5000n;
  assert.equal(run(s, transfer(payer, to, n)).ok, true);
  assert.equal(s.getAccount(payer), undefined);
  assert.equal(s.getBalance(to), n);
});
test("same address transfer keeps the original balance minus fee", () => {
  const s = setup();
  assert.equal(run(s, transfer(payer, payer, 500000n)).ok, true);
  assert.equal(s.getBalance(payer), 9995000n);
});
test("create, allocate, assign, seeded creation and insufficient signers", () => {
  const s = setup();
  const create = createAccount(payer, to, 1000000n, 8, program);
  assert.equal(run(s, create).error.code, "MissingRequiredSignature");
  const multi = (ix) => s.sendTransaction({ ...tx(ix), signers: [payer, to] });
  assert.equal(multi(create).fee, 10000n);
  assert.equal(s.getAccount(to).data.length, 8);
  assert.equal(s.getAccount(to).owner, program);
  assert.equal(multi(create).error.code, "AccountAlreadyInUse");
  s.airdrop(other, 1000000n);
  const allocate = Buffer.alloc(12);
  allocate.writeUInt32LE(8);
  allocate.writeBigUInt64LE(8n, 4);
  const metas = [{ address: other, role: 3 }];
  const assign = Buffer.from([1, 0, 0, 0, ...publicKey(program)]);
  assert.equal(
    s.sendTransaction({
      signers: [other],
      instructions: [allocate, assign].map((data) => ({
        programAddress: SYSTEM_PROGRAM,
        accounts: metas,
        data,
      })),
    }).ok,
    true,
  );
  assert.equal(s.getAccount(other).owner, program);
  const seed = Buffer.from("hello"),
    derived = createWithSeed(payer, seed, program);
  const data = Buffer.concat([
    Buffer.from([3, 0, 0, 0]),
    publicKey(payer),
    Buffer.from([5, 0, 0, 0, 0, 0, 0, 0]),
    seed,
    create.data.subarray(4),
  ]);
  const r = run(s, {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: payer, role: 3 },
      { address: derived, role: 1 },
    ],
    data,
  });
  assert.equal(r.ok, true);
  assert.equal(s.getAccount(derived).owner, program);
});
test("compiled counter, duplicate metas and atomic rollback", () => {
  const s = setup();
  s.addProgram(program, fixture("counter"));
  const original = Buffer.alloc(4);
  s.setAccount(to, { owner: program, lamports: 1000000n, data: original });
  original[0] = 99;
  const inc = instruction(program);
  const seen = [];
  const result = s.sendTransaction(tx(inc), {
    trace: (step) => seen.push(step.instruction.pc),
  });
  assert.equal(result.unitsConsumed, 1058);
  assert.equal(seen.length, 858);
  assert.equal(s.getAccount(to).data[0], 1);
  const twice = { ...inc, accounts: [{ address: to }, ...inc.accounts] };
  assert.equal(run(s, twice).ok, true);
  assert.equal(s.getAccount(to).data[0], 2);
  assert.equal(run(s, inc, transfer(payer, other, 1000000000n)).ok, false);
  assert.equal(s.getAccount(to).data[0], 2);
  const readonly = run(s, instruction(program, 0));
  assert.equal(readonly.error.code, "ProgramFailedToComplete");
  assert.match(readonly.logs.join(" "), /must be writable/);
  assert.equal(s.getAccount(to).data[0], 2);
});
test("clock, panic and logs from real programs", () => {
  const s = setup();
  s.addProgram(program, fixture("litesvm_clock_example"));
  const ix = { programAddress: program, data: Uint8Array.of(0) };
  s.setClock({ unixTimestamp: 1735689600n });
  assert.equal(run(s, ix).error.code, "ProgramFailedToComplete");
  s.setClock({ unixTimestamp: 50n });
  assert.equal(run(s, ix).ok, true);
  s.addProgram(program, fixture("spl_example_logging"));
  const r = run(s, instruction(program, 0));
  assert.ok(r.logs.includes("Program log: static string"));
  assert.ok(r.logs.includes("Program log: " + to));
});
test("bundled memo reports failed signer and logs utf8", () => {
  const s = setup();
  const memo = { programAddress: MEMO_PROGRAM, data: Buffer.from("Héllo 🌍") };
  assert.ok(run(s, memo).logs.includes("Program log: Héllo 🌍"));
  assert.equal(
    run(s, { ...memo, accounts: [{ address: to }] }).error.code,
    "MissingRequiredSignature",
  );
  assert.equal(
    new SVM({ splPrograms: false }).sendTransaction({ instructions: [memo] })
      .error.code,
    "InvalidProgramForExecution",
  );
});
for (const [reason, store, role, owner] of [
  ["ReadonlyDataModified", [0x72, 1, 0, 1, 96], 0, program],
  ["ExternalAccountDataModified", [0x72, 1, 0, 1, 96], 1, other],
  ["ExternalAccountLamportSpend", [0x7a, 1, 0, 1, 80], 1, other],
  ["UnbalancedInstruction", [0x7a, 1, 0, 1, 80], 1, program],
  ["ReadonlyLamportChange", [0x7a, 1, 0, 1, 80], 0, program],
  ["ModifiedProgramId", [0x72, 1, 0, 99, 48], 1, other],
  ["InvalidRealloc", [0x7a, 1, 0, 10242, 88], 1, program],
])
  test(reason, () => {
    const s = setup();
    s.addRawProgram(program, code(store, exit));
    s.setAccount(to, { owner, lamports: 1000000n, data: Uint8Array.of(0) });
    const before = s.getAccount(to);
    assert.equal(run(s, instruction(program, role)).error.code, reason);
    assert.deepEqual(s.getAccount(to), before);
  });
test("raw program returns data and trace callbacks cannot mutate the running bank", () => {
  const s = setup();
  s.addRawProgram(
    program,
    code(
      [0x07, 1, 0, 96],
      mov(2, 1),
      [0x85, 0, 0, syscallId("sol_set_return_data")],
      exit,
    ),
  );
  s.setAccount(to, {
    lamports: 1000000n,
    data: Uint8Array.of(77),
    owner: program,
  });
  const r = s.sendTransaction(tx(instruction(program)), {
    trace: () =>
      assert.throws(() => s.airdrop(to, 10n), {
        code: "TransactionInProgress",
      }),
  });
  assert.deepEqual(r.returnData, {
    programAddress: program,
    data: Uint8Array.of(77),
  });
  assert.ok(r.logs.includes("Program return: " + program + " TQ=="));
});
test("blockhash validity is deterministic across forks", () => {
  const s = setup(),
    hash = s.latestBlockhash(),
    f = s.fork();
  assert.equal(s.advanceBlock(150n), f.advanceBlock(150n));
  assert.equal(
    s.simulateTransaction({ ...tx(pay), recentBlockhash: hash }).ok,
    true,
  );
  s.advanceBlock();
  assert.equal(
    s.sendTransaction({ ...tx(pay), recentBlockhash: hash }).error.code,
    "BlockhashNotFound",
  );
});

test("seeded allocation, assignment and transfers use the signed base", () => {
  const s = setup();
  const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  for (const op of [9, 10, 11]) {
    const seed = Buffer.from([op]);
    const owner = op === 11 ? SYSTEM_PROGRAM : program;
    const target = createWithSeed(payer, seed, owner);
    s.airdrop(target, 2000000n);
    const accounts = [
      { address: target, role: 1 },
      { address: payer, role: 2 },
    ];
    if (op === 11) accounts.push({ address: to, role: 1 });
    const data = Buffer.concat([
      Buffer.from([op, 0, 0, 0]),
      op === 11 ? u64(1000000) : publicKey(payer),
      u64(1),
      seed,
      ...(op === 9 ? [u64(4)] : []),
      publicKey(owner),
    ]);
    const ix = { programAddress: SYSTEM_PROGRAM, accounts, data };
    const r = run(s, ix);
    assert.equal(r.ok, true, r.error?.message);
    assert.equal(s.getAccount(target).owner, owner);
    assert.equal(s.getAccount(target).data.length, op === 9 ? 4 : 0);
    if (op === 11) assert.equal(s.getBalance(to), 1000000n);
    ix.accounts[0] = { address: other, role: 1 };
    assert.equal(run(s, ix).error.code, "AddressWithSeedMismatch");
  }
  assert.equal(
    run(s, { programAddress: SYSTEM_PROGRAM, data: Buffer.of(99, 0, 0, 0) })
      .error.code,
    "UnsupportedSystemInstruction",
  );
  assert.equal(run(s, budget(99, 0)).error.code, "InvalidInstructionData");
});
test("clock values are copied at the bank boundary", () => {
  const s = new SVM();
  const clock = s.getClock();
  clock.slot = 7n;
  assert.equal(s.getClock().slot, 0n);
  s.setClock(clock);
  assert.equal(s.getClock().slot, 7n);
});
