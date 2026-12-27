import { check, SvmError } from "./errors.js";
import { alu, jumps, pqr, type SbpfVersion } from "./instructions.js";
import { loadRaw } from "./elf.js";
import { syscallId } from "./vm.js";

function integer(s: string) {
  const match = /^([+-]?)\s*(0x[\da-f]+|\d+)$/i.exec(s);
  check(match, "InvalidAssembly", "Expected integer, got " + s);
  return match[1] === "-" ? -BigInt(match[2]) : BigInt(match[2]);
}
function reg(s: string) {
  check(/^r(?:[0-9]|10)$/.test(s), "InvalidAssembly", "Invalid register " + s);
  return Number(s.slice(1));
}
function memory(s: string) {
  const m = /^\[\s*(r\d+)\s*([+-].+)?\]$/.exec(s);
  check(m, "InvalidAssembly", "Expected [register+offset]");
  return {
    base: reg(m[1]),
    offset: m[2] ? Number(integer(m[2].trimEnd())) : 0,
  };
}

/** Assemble raw sBPF text. Numeric branch and call operands are relative to the next slot. */
export function assemble(source: string, version: SbpfVersion = 0): Uint8Array {
  const program = assembleProgram(source, version);
  check(
    program.entrypoint === 0,
    "InvalidAssembly",
    "Use assembleProgram for an entrypoint after slot zero",
  );
  return program.text;
}

/** Assemble an executable, preserving the optional entrypoint label. */
export function assembleProgram(source: string, version: SbpfVersion = 0) {
  const labels = new Map<string, number>();
  const lines: { pc: number; line: number; name: string; args: string[] }[] =
    [];
  let slots = 0;
  for (const [i, line] of source.split(/\r?\n/).entries()) {
    let text = line.replace(/(?:\/\/|#|;).*$/, "").trim();
    text = text.replace(/^\d+:\s*/, "");
    const label = /^([a-zA-Z_.$][\w.$]*):/.exec(text);
    if (label) {
      check(
        !labels.has(label[1]),
        "InvalidAssembly",
        "Duplicate label " + label[1],
      );
      labels.set(label[1], slots);
      text = text.slice(label[0].length).trim();
    }
    if (!text) continue;
    const separator = text.search(/\s/);
    const name = separator < 0 ? text : text.slice(0, separator);
    const args =
      separator < 0
        ? []
        : text
            .slice(separator)
            .split(",")
            .map((arg) => arg.trim());
    lines.push({ pc: slots, line: i + 1, name, args });
    if (name === ".fill") {
      const count = Number(integer(args[0]));
      check(
        args.length === 2 && count >= 0 && count <= 1310720,
        "InvalidAssembly",
      );
      slots += count;
    } else slots += name === "lddw" ? 2 : 1;
  }
  check(slots <= 1310720, "InvalidProgramLength");
  const out = Buffer.alloc(slots * 8);
  for (const { pc, line, name, args } of lines) {
    const fail = (why: string): never => {
      throw new SvmError("InvalidAssembly", "Line " + line + ": " + why, pc);
    };
    const arity = (n: number) => {
      if (args.length !== n || args.includes(""))
        fail("Invalid operands for " + name);
    };
    const relative = (s: string) =>
      labels.has(s) ? BigInt(labels.get(s)! - pc - 1) : integer(s);
    const pos = pc * 8;
    function emit(op: number, dst = 0, src = 0, imm = 0n, off = 0) {
      if (off < -32768 || off > 32767) fail("Offset outside i16");
      if (imm < -2147483648n || imm > 4294967295n)
        fail("Immediate outside 32 bits");
      out[pos] = op;
      out[pos + 1] = dst | (src << 4);
      out.writeInt16LE(off, pos + 2);
      out.writeUInt32LE(Number(BigInt.asUintN(32, imm)), pos + 4);
    }
    const [a, b, c] = args;
    const mem = /^(ldx|stx|st)(b|h|w|dw)$/.exec(name);
    const endian = /^(be|le)(16|32|64)$/.exec(name);
    const base = name.replace(/(?:32|64)$/, "");
    const narrow = name.endsWith("32");
    if (name === ".fill") {
      const value = integer(b);
      if (value < -(1n << 63n) || value >= 1n << 64n)
        fail("Value outside 64 bits");
      const count = Number(integer(a));
      for (let i = 0; i < count; i++)
        out.writeBigUInt64LE(BigInt.asUintN(64, value), pos + i * 8);
    } else if (name === "exit") {
      arity(0);
      emit(0x95);
    } else if (name === "lddw") {
      arity(2);
      const n = integer(b);
      if (n < -(1n << 63n) || n >= 1n << 64n) fail("Immediate outside 64 bits");
      emit(0x18, reg(a), 0, n & 0xffffffffn);
      out.writeUInt32LE(Number(BigInt.asUintN(32, n >> 32n)), pos + 12);
    } else if (name === "syscall") {
      arity(1);
      emit(
        0x85,
        0,
        0,
        /^[+-]?\s*\d/.test(a) ? integer(a) : BigInt(syscallId(a)),
      );
    } else if (name === "call") {
      arity(1);
      emit(0x85, 0, 1, relative(a));
    } else if (name === "callx") {
      arity(1);
      const r = reg(a);
      emit(
        0x8d,
        version >= 3 ? r : 0,
        version === 2 ? r : 0,
        version <= 1 ? BigInt(r) : 0n,
      );
    } else if (name === "ja") {
      arity(1);
      emit(5, 0, 0, 0n, Number(relative(a)));
    } else if (endian) {
      arity(1);
      emit(endian[1] === "be" ? 0xdc : 0xd4, reg(a), 0, BigInt(endian[2]));
    } else if (mem) {
      arity(2);
      const [, op, size] = mem,
        load = op === "ldx";
      const { base, offset } = memory(load ? b : a);
      const i = ["b", "h", "w", "dw"].indexOf(size);
      const opcode =
        version === 2
          ? [0x20, 0x30, 0x80, 0x90][i] + (load ? 12 : op === "stx" ? 15 : 7)
          : [0x70, 0x68, 0x60, 0x78][i] + (load ? 1 : op === "stx" ? 3 : 2);
      emit(
        opcode,
        load ? reg(a) : base,
        load ? base : op === "stx" ? reg(b) : 0,
        op === "st" ? integer(b) : 0n,
        offset,
      );
    } else if (base === "neg") {
      arity(1);
      if (version === 2) fail("neg requires v0, v1, v3 or v4");
      emit(narrow ? 0x84 : 0x87, reg(a));
    } else {
      const jump = jumps.indexOf(base),
        math = alu.indexOf(base),
        product = pqr.indexOf(base);
      if (!base || base === "end" || base === "ja")
        fail("Unknown mnemonic " + name);
      arity(jump > 0 ? 3 : 2);
      const x = b.startsWith("r");
      let opcode = 0;
      if (jump > 0) {
        if (narrow && version < 3) fail("JMP32 requires v3 or newer");
        opcode = jump * 16 + (narrow ? 6 : 5);
      } else if (product > 0) {
        if (version !== 2) fail("Product and quotient instructions require v2");
        opcode = product * 32 + (narrow ? 6 : 22);
      } else if (math >= 0) {
        if (version === 2 && [2, 3, 8, 9].includes(math))
          fail("Use the v2 arithmetic instructions");
        opcode = math * 16 + (narrow ? 4 : 7);
      } else fail("Unknown mnemonic " + name);
      // Upstream portable assembly uses explicit frame adjustments as no-ops on fixed-frame targets.
      if (
        opcode === 7 &&
        reg(a) === 10 &&
        !x &&
        version !== 1 &&
        version !== 2
      ) {
        integer(b);
        emit(0x47);
      } else
        emit(
          opcode + (x ? 8 : 0),
          reg(a),
          x ? reg(b) : 0,
          x ? 0n : integer(b),
          jump > 0 ? Number(relative(c)) : 0,
        );
    }
  }
  const program = loadRaw(out, version);
  program.entrypoint = labels.get("entrypoint") ?? 0;
  check(
    program.instructions[program.entrypoint],
    "InvalidAssembly",
    "Expected instruction at entrypoint",
  );
  return program;
}
