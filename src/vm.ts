import { asError, check, SvmError } from "./errors.js";
import { loadRaw, type Executable } from "./elf.js";
import type { Instruction, SbpfVersion } from "./instructions.js";
import { INPUT_START, STACK_START, Memory, Meter } from "./memory.js";

export type Syscall = (
  memory: Memory,
  meter: Meter,
  a: bigint,
  b: bigint,
  c: bigint,
  d: bigint,
  e: bigint,
) => bigint;
export interface TraceStep {
  instruction: Instruction;
  registers: readonly bigint[];
  depth: number;
  units: number;
}
export interface VmOptions {
  input?: Uint8Array;
  version?: SbpfVersion;
  heapSize?: number;
  computeLimit?: number;
  meter?: Meter;
  syscalls?: Readonly<Record<string, Syscall>>;
  trace?: (step: TraceStep) => void;
  metadata?: {
    dataAddress: bigint;
    dataLength: bigint;
    accountPointers: bigint;
    accountCount: bigint;
  };
}

/** Solana's Murmur3 symbol identifier for static syscalls. */
export function syscallId(name: string): number {
  const bytes = Buffer.from(name);
  const rot = (n: number, k: number) => (n << k) | (n >>> (32 - k));
  let h = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const len = Math.min(4, bytes.length - i);
    const k = bytes.readUIntLE(i, len);
    h ^= Math.imul(rot(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
    if (len === 4) h = Math.imul(rot(h, 13), 5) + 0xe6546b64;
  }
  h ^= bytes.length;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
const unsigned = BigInt.asUintN,
  signed = BigInt.asIntN;
function arithmetic(
  ins: Instruction,
  left: bigint,
  right: bigint,
  v2: boolean,
) {
  const { width: w, opcode, imm, register } = ins;
  const a = unsigned(w, left),
    b = unsigned(w, right),
    op = opcode >> 4;
  if (ins.kind === "pqr") {
    const key = opcode >> 5;
    if (key === 4) return unsigned(w, a * b);
    const x = key >= 5 ? signed(w, a) : a;
    const y = key >= 5 ? signed(w, b) : register ? b : unsigned(32, b);
    if (key === 1 || key === 5) return (x * y) >> 64n;
    check(y !== 0n, "DivisionByZero");
    check(!(x === -(1n << BigInt(w - 1)) && y === -1n), "DivisionOverflow");
    return unsigned(w, key % 2 ? x % y : x / y);
  }
  const shift = b & BigInt(w - 1);
  const extend = v2 ? unsigned : signed;
  switch (op) {
    case 0:
      return extend(w, a + b);
    case 1:
      return extend(w, v2 && !register ? b - a : a - b);
    case 2:
      return extend(w, a * b);
    case 3:
      check(b !== 0n, "DivisionByZero");
      return a / b;
    case 4:
      return a | b;
    case 5:
      return a & b;
    case 6:
      return unsigned(w, a << shift);
    case 7:
      return a >> shift;
    case 8:
      return unsigned(w, -a);
    case 9:
      check(b !== 0n, "DivisionByZero");
      return a % b;
    case 10:
      return a ^ b;
    case 11:
      return v2 && register ? signed(w, b) : b;
    case 12:
      return unsigned(w, signed(w, a) >> shift);
    case 13: {
      if (!register) return unsigned(Number(imm), left);
      let result = 0n;
      for (let i = 0n; i < imm; i += 8n)
        result = (result << 8n) | ((left >> i) & 255n);
      return result;
    }
    case 15:
      return left | (imm << 32n);
    default:
      throw new SvmError("InvalidInstruction");
  }
}
function branch(ins: Instruction, left: bigint, right: bigint) {
  const op = ins.opcode >> 4;
  const cast = op === 6 || op === 7 || op >= 12 ? signed : unsigned;
  const a = cast(ins.width, left),
    b = cast(ins.width, right);
  switch (op) {
    case 0:
      return true;
    case 1:
      return a === b;
    case 2:
    case 6:
      return a > b;
    case 3:
    case 7:
      return a >= b;
    case 4:
      return (a & b) !== 0n;
    case 5:
      return a !== b;
    case 10:
    case 12:
      return a < b;
    case 11:
    case 13:
      return a <= b;
  }
}

/** Run raw text or a loaded ELF in fresh memory. The returned input contains program writes. */
export function execute(
  program: Executable | Uint8Array,
  options: VmOptions = {},
) {
  const p =
    program instanceof Uint8Array ? loadRaw(program, options.version) : program;
  const meter = options.meter ?? new Meter(options.computeLimit ?? 200_000);
  const start = meter.used;
  const input = new Uint8Array(options.input ?? []);
  const memory = new Memory(p, input, options.heapSize ?? 32768);
  const syscalls = new Map(
    Object.entries(options.syscalls ?? {}).map(([name, fn]) => [
      syscallId(name),
      fn,
    ]),
  );
  const frames: { pc: number; saved: BigUint64Array }[] = [];
  const r = new BigUint64Array(11);
  const dynamic = p.version === 1 || p.version === 2;
  r[1] = INPUT_START;
  if (options.metadata) {
    const { dataAddress, dataLength, accountPointers, accountCount } =
      options.metadata;
    r.set([dataAddress, dataLength, accountPointers, accountCount], 2);
  }
  r[10] = STACK_START + (dynamic ? 262144n : 4096n);
  let pc = p.entrypoint;
  try {
    for (;;) {
      const ins = p.instructions[pc];
      check(ins, "ExecutionOverrun");
      meter.consume();
      if (options.trace)
        options.trace({
          instruction: { ...ins },
          registers: Array.from(r),
          depth: frames.length,
          units: meter.used,
        });
      const { dst, src, imm, offset, register, kind, width } = ins;
      const rhs = register ? r[src] : imm;
      let next = pc + 1;
      switch (kind) {
        case "lddw":
          r[dst] = imm;
          next++;
          break;
        case "load":
          r[dst] = memory.load(
            unsigned(64, r[src] + BigInt(offset)),
            width / 8,
          );
          break;
        case "store":
          memory.store(unsigned(64, r[dst] + BigInt(offset)), rhs, width / 8);
          break;
        case "alu":
        case "pqr":
          r[dst] = arithmetic(ins, r[dst], rhs, p.version === 2);
          break;
        case "jump":
          if (branch(ins, r[dst], rhs)) next += offset;
          break;
        case "call":
        case "callx": {
          let target = p.calls.get(pc);
          if (kind === "callx") {
            const address =
              r[p.version === 2 ? src : p.version >= 3 ? dst : Number(imm)];
            target = Number(unsigned(64, address - p.textAddress) / 8n);
          } else if (target === undefined && src === 1)
            target = next + Number(imm);
          if (typeof target === "number") {
            check(frames.length < 63, "CallDepthExceeded");
            check(p.instructions[target], "CallOutsideTextSegment");
            frames.push({ pc: next, saved: r.slice(6) });
            if (!dynamic) r[10] += 4096n;
            next = target;
          } else {
            const id =
              target === undefined
                ? Number(unsigned(32, imm))
                : syscallId(target);
            const fn = syscalls.get(id);
            check(fn, "UnknownSyscall", `Unregistered syscall ${target ?? id}`);
            r[0] = fn(memory, meter, r[1], r[2], r[3], r[4], r[5]);
          }
          break;
        }
        case "exit": {
          const frame = frames.pop();
          if (!frame)
            return {
              returnValue: r[0],
              registers: Array.from(r),
              unitsConsumed: meter.used - start,
              input,
            };
          r.set(frame.saved, 6);
          next = frame.pc;
        }
      }
      pc = next;
    }
  } catch (e) {
    const error = asError(e);
    if (error.pc !== undefined) throw error;
    throw new SvmError(error.code, error.message, pc, error.customCode);
  }
}
