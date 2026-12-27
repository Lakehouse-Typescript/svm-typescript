import { test } from "node:test";
import assert from "node:assert/strict";
import { assemble } from "../dist/assembler.js";
import { disassemble } from "../dist/instructions.js";

test("whitespace separates tokens and preserves signs and address offsets", () => {
  for (const line of [
    "mov r0, 1 2",
    "mov r 0, 42",
    "mov r0, 0 x10",
    "mov r0, - 6 4",
    "mov r0, r 1",
    "ldxw r0, [ r1 0 - 4 ]",
    "ldxw r0, [ r10 - 1 2 ]",
    ".fill 1 2, 0x95",
  ]) {
    assert.throws(() => assemble(line), { code: "InvalidAssembly" }, line);
  }
  const source = [
    "start: mov\tr0 , - 0x2a ; value",
    "stxw [ r10 - 4 ], r0",
    "ldxw r1, [ r10 - 4 ]",
    "ja + 0",
    "exit",
  ].join("\r\n");
  assert.deepEqual(disassemble(assemble(source)), [
    "0: mov64 r0, -42",
    "1: stxw [r10-4], r0",
    "2: ldxw r1, [r10-4]",
    "3: ja +0",
    "4: exit",
  ]);
  assert.deepEqual(assemble("syscall + 42"), assemble("syscall 42"));
});

test("wide immediates occupy two slots and render a single line", () => {
  const text = assemble("lddw r0, 0x123456789abcdef0\nadd r0, 7\nexit");
  const lines = disassemble(text);
  assert.deepEqual(lines, [
    "0: lddw r0, 0x123456789abcdef0",
    "2: add64 r0, 7",
    "3: exit",
  ]);
  assert.deepEqual(assemble(lines.join("\n")), text);
});
