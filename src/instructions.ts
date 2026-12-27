import { check, SvmError } from "./errors.js";
export type SbpfVersion = 0 | 1 | 2 | 3 | 4;
export interface Instruction {
  pc: number;
  opcode: number;
  dst: number;
  src: number;
  offset: number;
  imm: bigint;
  kind:
    | "load"
    | "store"
    | "alu"
    | "jump"
    | "call"
    | "callx"
    | "exit"
    | "pqr"
    | "lddw";
  width: number;
  register: boolean;
  mnemonic: string;
}

export const alu = [
  "add",
  "sub",
  "mul",
  "div",
  "or",
  "and",
  "lsh",
  "rsh",
  "neg",
  "mod",
  "xor",
  "mov",
  "arsh",
  "end",
  "",
  "hor",
];
export const jumps = [
  "ja",
  "jeq",
  "jgt",
  "jge",
  "jset",
  "jne",
  "jsgt",
  "jsge",
  "",
  "",
  "jlt",
  "jle",
  "jslt",
  "jsle",
];
export const pqr = [
  "",
  "uhmul",
  "udiv",
  "urem",
  "lmul",
  "shmul",
  "sdiv",
  "srem",
];

/** Decode and verify an entire text segment. Indexed by instruction slot, with a hole after lddw. */
export function decode(
  text: Uint8Array,
  version: SbpfVersion = 0,
): Instruction[] {
  check([0, 1, 2, 3, 4].includes(version), "UnsupportedVersion");
  check(
    text.length > 0 && text.length % 8 === 0 && text.length <= 10 * 1024 * 1024,
    "InvalidProgramLength",
  );
  const view = new DataView(text.buffer, text.byteOffset, text.byteLength);
  const out: Instruction[] = new Array(text.length / 8);
  const v2 = version === 2;
  for (let pc = 0; pc < out.length; pc++) {
    const i = pc * 8,
      opcode = text[i],
      dst = text[i + 1] & 15,
      src = text[i + 1] >> 4;
    const offset = view.getInt16(i + 2, true),
      k = view.getInt32(i + 4, true);
    const cls = opcode & 7,
      op = opcode >> 4,
      x = !!(opcode & 8);
    const invalid = (why = "InvalidInstruction"): never => {
      throw new SvmError(why, `${why} (opcode 0x${opcode.toString(16)})`, pc);
    };
    let kind: Instruction["kind"] = "alu",
      width = cls === 4 ? 32 : 64,
      register = x,
      imm = BigInt(k),
      mnemonic = "";
    if (opcode === 0x18 && !v2) {
      if (text[i + 8] !== 0) invalid("IncompleteLddw");
      imm = ((view.getBigUint64(i + 8, true) >> 32n) << 32n) | BigInt(k >>> 0);
      mnemonic = kind = "lddw";
    } else if (!v2 && (opcode & 0xe0) === 0x60 && cls >= 1 && cls <= 3) {
      kind = cls === 1 ? "load" : "store";
      width = [32, 16, 8, 64][(opcode >> 3) & 3];
      register = cls !== 2;
    } else if (
      v2 &&
      [2, 3, 8, 9].includes(op) &&
      (cls === 7 || (cls === 4 && x))
    ) {
      kind = cls === 4 ? "load" : "store";
      width = 8 << [2, 3, 8, 9].indexOf(op);
    } else if (opcode === 0x95) mnemonic = kind = "exit";
    else if (opcode === 0x85) {
      mnemonic = kind = "call";
      if (version >= 3 && src > 1) invalid();
    } else if (opcode === 0x8d) {
      mnemonic = kind = "callx";
      const r = v2 ? src : version >= 3 ? dst : k;
      if (r < 0 || r >= 10) invalid("InvalidRegister");
    } else if (cls === 5 || (cls === 6 && version >= 3)) {
      kind = "jump";
      width = cls === 6 ? 32 : 64;
      if (!jumps[op] || (op === 0 && opcode !== 5)) invalid();
      mnemonic = jumps[op] + (cls === 6 ? "32" : "");
      const target = pc + 1 + offset;
      if (target < 0 || target >= out.length || !text[8 * target])
        invalid("InvalidJump");
    } else if (cls === 6 && v2) {
      kind = "pqr";
      width = opcode & 16 ? 64 : 32;
      const operation = opcode >> 5;
      if (!operation || (width === 32 && [1, 5].includes(operation))) invalid();
      if (!x && !k && [2, 3, 6, 7].includes(operation))
        invalid("DivisionByZero");
      mnemonic = pqr[operation] + width;
    } else if (cls === 4 || cls === 7) {
      if (
        !alu[op] ||
        (v2 && [2, 3, 8, 9].includes(op)) ||
        (op === 8 && x) ||
        (op === 15 && (!v2 || opcode !== 0xf7))
      )
        invalid();
      if (!x && [3, 9].includes(op) && !k) invalid("DivisionByZero");
      if (!x && [6, 7, 12].includes(op) && (k < 0 || k >= width))
        invalid("InvalidShift");
      if (op === 13) {
        if (cls !== 4 || (!x && v2) || ![16, 32, 64].includes(k))
          invalid("InvalidEndian");
        mnemonic = (x ? "be" : "le") + k;
      } else mnemonic = alu[op] + width;
    } else invalid();
    if (
      src > 10 ||
      dst > 10 ||
      (dst === 10 &&
        kind !== "store" &&
        !((version === 1 || v2) && opcode === 7 && k % 64 === 0))
    )
      invalid("InvalidRegister");
    if (kind === "load" || kind === "store")
      mnemonic =
        (kind === "load" ? "ldx" : register ? "stx" : "st") +
        { 8: "b", 16: "h", 32: "w", 64: "dw" }[width];
    out[pc] = {
      pc,
      opcode,
      dst,
      src,
      offset,
      imm,
      kind,
      width,
      register,
      mnemonic,
    };
    if (kind === "lddw") pc++;
  }
  return out;
}
export function disassemble(
  text: Uint8Array,
  version: SbpfVersion = 0,
): string[] {
  const lines: string[] = [];
  // forEach skips the second slot of each lddw.
  decode(text, version).forEach(
    ({ pc, kind, mnemonic, dst, src, offset, imm, register }) => {
      const rhs = register ? "r" + src : imm.toString();
      const mem = (r: number) => `[r${r}${offset < 0 ? "" : "+"}${offset}]`;
      let args = "";
      switch (kind) {
        case "jump":
          args =
            (mnemonic === "ja" ? "" : `r${dst}, ${rhs}, `) +
            (offset >= 0 ? "+" : "") +
            offset;
          break;
        case "call":
          if (src === 0) {
            mnemonic = "syscall";
            args = "0x" + BigInt.asUintN(32, imm).toString(16);
          } else args = String(imm);
          break;
        case "callx":
          args = "r" + (version === 2 ? src : version >= 3 ? dst : imm);
          break;
        case "load":
          args = `r${dst}, ${mem(src)}`;
          break;
        case "store":
          args = `${mem(dst)}, ${rhs}`;
          break;
        case "exit":
          break;
        case "lddw":
          args = `r${dst}, 0x${imm.toString(16)}`;
          break;
        default:
          args = "r" + dst + (/^(neg|le|be)/.test(mnemonic) ? "" : ", " + rhs);
      }
      lines.push(args ? `${pc}: ${mnemonic} ${args}` : `${pc}: ${mnemonic}`);
    },
  );
  return lines;
}
