import test from "node:test";
import assert from "node:assert/strict";
import { SVM, assemble } from "../dist/index.js";
import { key } from "./helpers.mjs";

const caller = key(1),
  callee = key(2),
  target = key(3);
// Build SolAccountInfo, SolAccountMeta and SolInstruction in the caller's stack.
function invoke({ role = 1, signer = false, fail = false } = {}) {
  const bank = new SVM();
  bank.setAccount(target, {
    owner: callee,
    lamports: 1000000n,
    data: Uint8Array.of(42),
  });
  bank.addRawProgram(
    callee,
    assemble(`
    stb [r1+96], 77
    mov r0, ${fail ? 5 : 0}
    exit
  `),
  );
  bank.addRawProgram(
    caller,
    assemble(`
    ldxdw r6, [r4]
    ldxdw r7, [r4+8]
    add r7, 8
    add r6, 8
    stxdw [r10-56], r6
    stxdw [r10-72], r6
    add r6, 32
    stxdw [r10-24], r6
    add r6, 32
    stxdw [r10-48], r6
    add r6, 16
    stxdw [r10-32], r6
    stdw [r10-40], 1
    stb [r10-64], 1
    stb [r10-63], ${signer ? 1 : 0}
    stxdw [r10-112], r7
    mov r8, r10
    sub r8, 72
    stxdw [r10-104], r8
    stdw [r10-96], 1
    mov r1, r10
    sub r1, 112
    mov r2, r10
    sub r2, 56
    mov r3, 1
    mov r4, 0
    mov r5, 0
    syscall sol_invoke_signed_c
    exit
  `),
  );
  const result = bank.sendTransaction({
    instructions: [
      {
        programAddress: caller,
        accounts: [{ address: target, role }, { address: callee }],
      },
    ],
  });
  return { value: bank.getAccount(target).data[0], result };
}
test("C CPI synchronizes callee-owned writes back to the caller", () => {
  const { value, result } = invoke();
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(value, 77);
  assert.equal(result.innerInstructions[0].stackHeight, 2);
  assert.equal(result.innerInstructions[0].instruction.programAddress, callee);
});
test("C CPI enforces writable and signer privileges", () => {
  for (const options of [{ role: 0 }, { signer: true }]) {
    const { value, result } = invoke(options);
    assert.equal(value, 42);
    assert.equal(result.error.code, "PrivilegeEscalation");
    assert.equal(result.innerInstructions.length, 0);
  }
});
test("C CPI propagates a nested program error and rolls back writes", () => {
  const { value, result } = invoke({ fail: true });
  assert.equal(value, 42);
  assert.equal(result.error.customCode, 5n);
  assert.equal(result.instructionIndex, 0);
});
