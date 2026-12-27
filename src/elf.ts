import { check } from "./errors.js";
import { decode, type Instruction, type SbpfVersion } from "./instructions.js";

export const PROGRAM_START = 1n << 32n;
export interface Executable {
  version: SbpfVersion;
  text: Uint8Array;
  textAddress: bigint;
  rodata: Uint8Array;
  entrypoint: number;
  instructions: Instruction[];
  /** Legacy ELF calls, keyed by call site. */
  calls: Map<number, number | string>;
}

export function loadRaw(
  text: Uint8Array,
  version: SbpfVersion = 0,
): Executable {
  const bytes = new Uint8Array(text);
  return {
    version,
    text: bytes,
    textAddress: PROGRAM_START,
    rodata: version >= 3 ? new Uint8Array() : bytes,
    entrypoint: 0,
    instructions: decode(bytes, version),
    calls: new Map(),
  };
}

function valid(value: unknown): asserts value {
  check(value, "InvalidElf", "Malformed Solana ELF image");
}
/** Load a little-endian ELF64 shared object. Keep relocations private to this copy. */
export function loadElf(input: Uint8Array): Executable {
  valid(input.length >= 64 && input.length <= 10 * 1024 * 1024);
  const bytes = Buffer.from(input);
  const u16 = (i: number) => bytes.readUInt16LE(i),
    u32 = (i: number) => bytes.readUInt32LE(i),
    u64 = (i: number) => Number(bytes.readBigUInt64LE(i));
  valid(
    u32(0) === 0x464c457f &&
      bytes[4] === 2 &&
      bytes[5] === 1 &&
      bytes[6] === 1 &&
      bytes[7] === 0 &&
      u16(16) === 3 &&
      [247, 263].includes(u16(18)) &&
      u32(20) === 1 &&
      u16(52) === 64,
  );
  const version = u32(48) as SbpfVersion;
  check(version <= 4, "UnsupportedVersion");
  const calls = new Map<number, number | string>();
  function range(start: number, size: number) {
    valid(start >= 0 && size >= 0 && start + size <= bytes.length);
    return bytes.subarray(start, start + size);
  }
  const ph = u64(32),
    count = u16(56);
  valid(count <= 64 && u16(54) === 56);
  range(ph, count * 56);
  if (version >= 3) {
    valid(ph === 64 && count >= 1);
    let cursor = ph + count * 56;
    function segment(i: number, flags: number, address: number) {
      valid(i < count);
      const h = ph + i * 56,
        size = u64(h + 32);
      valid(
        u32(h) === 1 &&
          u32(h + 4) === flags &&
          u64(h + 8) === cursor &&
          u64(h + 16) === address &&
          u64(h + 24) === address &&
          size === u64(h + 40) &&
          size % 8 === 0,
      );
      const data = range(cursor, size);
      cursor += size;
      return data;
    }
    const hasData = u32(ph + 4) === 4;
    const rodata = hasData ? segment(0, 4, 0) : new Uint8Array();
    const text = segment(+hasData, 1, Number(PROGRAM_START));
    const entrypoint = (u64(24) - Number(PROGRAM_START)) / 8;
    const instructions = decode(text, version);
    valid(instructions[entrypoint]);
    return {
      version,
      entrypoint,
      text,
      textAddress: PROGRAM_START,
      rodata,
      calls,
      instructions,
    };
  }
  const sh = u64(40),
    n = u16(60);
  valid(u16(58) === 64 && n > 0 && n <= 4096);
  range(sh, n * 64);
  const sections = Array.from({ length: n }, (_, i) => {
    const h = sh + i * 64;
    const s = {
      name: u32(h),
      type: u32(h + 4),
      addr: u64(h + 16),
      start: u64(h + 24),
      size: u64(h + 32),
      link: u32(h + 40),
    };
    if (s.type !== 8) range(s.start, s.size);
    return s;
  });
  type Section = (typeof sections)[number];
  function str(table: Section, pos: number) {
    valid(table && table.type === 3 && pos < table.size);
    const start = table.start + pos;
    const end = bytes
      .subarray(start, Math.min(start + 256, table.start + table.size))
      .indexOf(0);
    valid(end >= 0);
    return bytes.toString("utf8", start, start + end);
  }
  const names = sections[u16(62)];
  const mapped = new Map<string, Section>();
  let end = 0;
  for (const s of sections) {
    const name = str(names, s.name);
    valid(
      !name.startsWith(".bss") &&
        (!name.startsWith(".data") || name.startsWith(".data.rel.ro")),
    );
    if ([".text", ".rodata", ".data.rel.ro", ".eh_frame"].includes(name)) {
      valid(!mapped.has(name) && s.type !== 8 && s.addr === s.start);
      mapped.set(name, s);
      end = Math.max(end, s.start + s.size);
    }
  }
  const t = mapped.get(".text");
  valid(t);
  const text = range(t.start, t.size),
    entrypoint = (u64(24) - t.addr) / 8;
  const inText = (off: number) => off >= t.start && off < t.start + t.size;
  for (let i = 0; i < text.length; i += 8) {
    if (text[i] === 0x85 && i + 8 <= text.length) {
      const rel = text.readInt32LE(i + 4);
      if (rel !== -1) calls.set(i / 8, i / 8 + 1 + rel);
    }
  }
  const relocs = sections.filter((s) => s.type === 9);
  valid(relocs.length <= 1);
  for (const rel of relocs) {
    const syms = sections[rel.link];
    valid(rel.size % 16 === 0 && syms && syms.type === 11);
    for (let i = rel.start; i < rel.start + rel.size; i += 16) {
      const pos = u64(i),
        type = u32(i + 8),
        sym = u32(i + 12) * 24;
      valid(pos % 8 === 0 && pos + 8 <= end && [1, 8, 10].includes(type));
      if (type !== 8) valid(sym + 24 <= syms.size);
      const symbol = syms.start + sym;
      if (type === 10) {
        valid(inText(pos) && bytes[pos] === 0x85);
        const value = u64(symbol + 8);
        calls.set(
          (pos - t.start) / 8,
          value ? (value - t.addr) / 8 : str(sections[syms.link], u32(symbol)),
        );
      } else if (inText(pos)) {
        valid(pos + 16 <= t.start + t.size && bytes[pos] === 0x18);
        let addr =
          BigInt(u32(pos + 4)) +
          (type === 1
            ? bytes.readBigUInt64LE(symbol + 8)
            : BigInt(u32(pos + 12)) << 32n);
        valid(addr !== 0n || type === 1);
        if (addr < PROGRAM_START) addr += PROGRAM_START;
        bytes.writeUInt32LE(Number(addr & 0xffffffffn), pos + 4);
        bytes.writeUInt32LE(Number(BigInt.asUintN(32, addr >> 32n)), pos + 12);
      } else {
        valid(
          type === 8 &&
            [...mapped.values()].some(
              (s) => pos >= s.start && pos + 8 <= s.start + s.size,
            ),
        );
        bytes.writeBigUInt64LE(PROGRAM_START + BigInt(u32(pos + 4)), pos);
      }
    }
  }
  const instructions = decode(text, version);
  valid(instructions[entrypoint]);
  for (const target of calls.values())
    if (typeof target === "number") valid(instructions[target]);
  const rodata = Buffer.alloc(end);
  for (const s of mapped.values()) range(s.start, s.size).copy(rodata, s.start);
  return {
    version,
    entrypoint,
    text,
    textAddress: PROGRAM_START + BigInt(t.addr),
    rodata,
    calls,
    instructions,
  };
}
