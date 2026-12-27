import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assemble,
  assembleProgram,
  execute,
  disassemble,
} from "../dist/index.js";
test("labels, calls, slots and branch offsets", () => {
  const p = assembleProgram(`
  double:
    lsh r0, 1
    exit
  entrypoint:
    lddw r0, 0x100000000
    mov r6, 4
  again: call double
    sub r6, 1
    jne r6, 0, again
    exit`);
  assert.equal(p.entrypoint, 2);
  assert.equal(execute(p).returnValue, 1n << 36n);
});
for (const version of [0, 1, 2, 3, 4])
  test("assembly v" + version, () => {
    const text = assemble(
      `add64 r10, -64
  mov r1, 10
  stxw [r10-4], r1
  ldxw r0, [r10-4]
  stw [r10-4], 2
  ldxw r2, [r10-4]
  ${version === 2 ? "lmul" : "mul"}32 r0, r2
  be16 r0
  ja +1
  mov32 r0, 0
  exit`,
      version,
    );
    assert.equal(execute(text, { version }).returnValue, 5120n);
    assert.ok(disassemble(text, version).includes("3: ldxw r0, [r10-4]"));
  });
test("static syscall names, callx, fill directive and v2 operations", () => {
  const text = assemble("syscall example\nexit");
  assert.equal(
    execute(text, { syscalls: { example: () => 29n } }).returnValue,
    29n,
  );
  const indirect = assemble(
    "lddw r3, 0x100000030\ncallx r3\nexit\n.fill 2, 0xf\nmov r0, 42\nexit",
  );
  assert.equal(execute(indirect).returnValue, 42n);
  const v2 = assemble("mov r0, -8\nsdiv64 r0, 2\nexit", 2);
  assert.equal(execute(v2, { version: 2 }).returnValue, (1n << 64n) - 4n);
});
test("invalid assembly diagnostics", () => {
  for (const text of [
    "unknown r1, 3",
    "exit 3",
    "mov r0",
    "mov r12, 1",
    "mov r1, 4294967296",
    "ja nowhere",
    "x: exit\nx: exit",
    "ja 40000",
    "ldxw r2, [foo]",
    "lddw r0, 0x10000000000000000",
    "sdiv r0, 1",
    ".fill -1, 0",
  ])
    assert.throws(() => assemble(text), { code: "InvalidAssembly" });
});

test("raw disassembly can be assembled again with signed offsets and syscalls", () => {
  const text = assemble(`
    mov r0, 5
    again: sub r0, 1
    jne r0, 0, again
    syscall sol_log_
    call after
    exit
    after: mov r0, 0
    exit`);
  assert.deepEqual(assemble(disassemble(text).join("\n")), text);
});

test("callx disassembly preserves the version-specific register", () => {
  for (const version of [0, 1, 2, 3, 4]) {
    const text = assemble("callx r6\nexit", version);
    assert.equal(disassemble(text, version)[0], "0: callx r6");
  }
  assert.equal(execute(assemble("mov r0, -42\nneg r0\nexit")).returnValue, 42n);
  assert.equal(
    execute(assemble("mov r0, 1\nneg32 r0\nexit")).returnValue,
    0xffffffffn,
  );
  assert.throws(() => assemble("neg r0", 2), { code: "InvalidAssembly" });
});
