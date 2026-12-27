import test from "node:test";
import assert from "node:assert/strict";
import {
  loadElf,
  execute,
  decode,
  disassemble,
  syscallId,
  PROGRAM_START,
  INPUT_START,
  Meter,
} from "../dist/index.js";
import { code, exit, mov, fixture } from "./helpers.mjs";
const mask = 2n ** 64n - 1n;
for (const [name, value, units] of [
  ["relative_call", 3n, 16],
  ["relative_call_sbpfv0", 3n, 16],
  ["rodata_section", 42n, 3],
  ["rodata_section_sbpfv0", 42n, 3],
  ["reloc_64_64_sbpfv0", PROGRAM_START + 0x120n, 2],
  ["syscall_static", 0n, 5],
  ["syscall_reloc_64_32_sbpfv0", 0n, 5],
])
  test("upstream ELF " + name, () => {
    const original = fixture(name),
      p = loadElf(original);
    original.fill(0);
    const r = execute(p, {
      input: Uint8Array.of(1),
      syscalls: { log: () => 0n },
      computeLimit: units,
    });
    assert.equal(r.returnValue, value);
    assert.equal(r.unitsConsumed, units);
  });
test("64-bit immediates and PC trace", () => {
  const text = code([0x18, 0, 0, 0x89abcdef], [0, 0, 0, 0xfedcba98], exit);
  const seen = [];
  const r = execute(text, {
    trace: (s) => {
      seen.push(s.instruction.pc);
      s.registers[0] = 0n;
    },
  });
  assert.equal(r.returnValue, 0xfedcba9889abcdefn);
  assert.deepEqual(seen, [0, 2]);
  assert.deepEqual(disassemble(text), [
    "0: lddw r0, 0xfedcba9889abcdef",
    "2: exit",
  ]);
});
for (const [op, a, b, expected] of [
  [0x07, -1, 2, 1n],
  [0x17, 0, 1, mask],
  [0x27, -3, 2, mask - 5n],
  [0x37, -1, 3, mask / 3n],
  [0x47, 4, 2, 6n],
  [0x57, 6, 2, 2n],
  [0x67, 1, 63, 1n << 63n],
  [0x77, -1, 63, 1n],
  [0x87, 1, 0, mask],
  [0x97, -1, 2, 1n],
  [0xa7, 7, 2, 5n],
  [0xc7, -7, 2, mask - 1n],
  [0x04, 0x7fffffff, 1, 0xffffffff80000000n],
  [0x14, 0, 1, mask],
  [0x24, -2, 2, mask - 3n],
  [0x34, -1, 2, 0x7fffffffn],
  [0x84, 1, 0, 0xffffffffn],
  [0xc4, -8, 2, 0xfffffffen],
  [0xdc, 0x1234, 16, 0x3412n],
  [0xd4, -1, 32, 0xffffffffn],
])
  test("ALU 0x" + op.toString(16), () =>
    assert.equal(
      execute(code(mov(0, a), [op, 0, 0, b], exit)).returnValue,
      expected,
    ),
  );

test("register shifts mask the shift amount and calls restore callee saved registers", () => {
  const r = execute(
    code(
      mov(6, 1),
      mov(2, 65),
      [0x6f, 6, 2],
      [0x85, 0, 1, 2],
      [0xbf, 0, 6],
      exit,
      mov(6, 9),
      exit,
    ),
  );
  assert.equal(r.returnValue, 2n);
});
for (const [op, expected] of [
  [0x15, false],
  [0x25, true],
  [0x35, true],
  [0x45, true],
  [0x55, true],
  [0x65, false],
  [0x75, false],
  [0xa5, false],
  [0xb5, false],
  [0xc5, true],
  [0xd5, true],
]) {
  test("jump " + op.toString(16), () => {
    const r = execute(code(mov(2, -1), [op, 2, 0, 1, 1], mov(0, 1), exit));
    assert.equal(r.returnValue, expected ? 0n : 1n);
  });
}
test("v2 arithmetic, moved load/store, dynamic frame and high immediate", () => {
  const run = (...words) =>
    execute(code(...words, exit), { version: 2 }).returnValue;
  assert.equal(run(mov(0, 3), [0x17, 0, 0, 10]), 7n);
  assert.equal(run(mov(0, -9), [0xd6, 0, 0, 2]), mask - 3n);
  assert.equal(run(mov(0, -1), [0x36, 0, 0, 2]), 1n);
  assert.equal(run(mov(0, 1), [0xf7, 0, 0, 5]), (5n << 32n) | 1n);
  assert.equal(run([0x07, 10, 0, -64], [0x87, 10, 0, 42], [0x8c, 0, 10]), 42n);
  assert.equal(run(mov(0, 1), [0x14, 0, 0, 0]), 0xffffffffn);
  assert.throws(() => run([0x07, 10, 0, -1]), { code: "InvalidRegister" });
});
test("v3 jump32 compares only the low word", () => {
  const p = code(
    [0x18, 2, 0, 1],
    [0, 0, 0, 2],
    [0x16, 2, 0, 1, 1],
    mov(0, 1),
    exit,
  );
  assert.equal(execute(p, { version: 3 }).returnValue, 0n);
  assert.throws(() => decode(p), { code: "InvalidInstruction" });
});
test("input and stack changes are local to each execution", () => {
  const input = Buffer.alloc(16);
  const result = execute(
    code([0x7a, 10, 0, -2, -8], [0x79, 0, 10, 0, -8], [0x7b, 1, 0, 0, 1], exit),
    { input },
  );
  assert.equal(result.returnValue, mask - 1n);
  assert.equal(result.input[1], 254);
  assert.equal(input[1], 0);
  assert.equal(result.registers[1], INPUT_START);
});
test("syscalls share the meter with program execution", () => {
  assert.equal(syscallId("sol_log_"), 0x207559bd);
  const meter = new Meter(12);
  const r = execute(code([0x85, 0, 0, syscallId("test")], exit), {
    meter,
    syscalls: {
      test: (_, budget) => {
        budget.consume(10);
        return 9n;
      },
    },
  });
  assert.equal(r.returnValue, 9n);
  assert.equal(meter.used, 12);
});
for (const [name, program, reason] of [
  ["short text", Buffer.alloc(7), "InvalidProgramLength"],
  ["incomplete lddw", code([0x18], exit), "IncompleteLddw"],
  ["jump into lddw", code([5, 0, 0, 0, 1], [0x18], [0], exit), "InvalidJump"],
  ["jump beyond text", code([5, 0, 0, 0, 3], exit), "InvalidJump"],
  ["r10 write", code(mov(10, 1), exit), "InvalidRegister"],
  ["r11 read", code([0xbf, 0, 11], exit), "InvalidRegister"],
  ["invalid shift", code([0x67, 0, 0, 64], exit), "InvalidShift"],
  ["zero divisor", code([0x37], exit), "DivisionByZero"],
  ["zero register divisor", code([0x3f, 0, 2], exit), "DivisionByZero"],
  ["invalid callx", code([0x8d, 0, 0, 10], exit), "InvalidRegister"],
  ["unknown syscall", code([0x85], exit), "UnknownSyscall"],
  ["invalid opcode", code([0xff], exit), "InvalidInstruction"],
  ["overrun", code(mov(0, 1)), "ExecutionOverrun"],
  ["input bound", code([0x79, 0, 1], exit), "AccessViolation"],
  [
    "rodata write",
    code([0x18, 1], [0, 0, 0, 1], [0x72, 1], exit),
    "AccessViolation",
  ],
  ["recursion", code([0x85, 0, 1, -1], exit), "CallDepthExceeded"],
  ["meter", code([5, 0, 0, 0, -1]), "ComputationalBudgetExceeded"],
])
  test(name, () =>
    assert.throws(() => execute(program, { computeLimit: 80 }), {
      code: reason,
    }),
  );
test("ELF truncation and invalid version produce structured diagnostics", () => {
  const p = fixture("relative_call_sbpfv0");
  for (let n = 0; n < 100; n++)
    assert.throws(() => loadElf(p.subarray(0, n)), { code: "InvalidElf" });
  p.writeUInt32LE(99, 48);
  assert.throws(() => loadElf(p), { code: "UnsupportedVersion" });
});
