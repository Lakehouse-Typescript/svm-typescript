import {
  address,
  MAX_DATA,
  publicKey,
  U64_MAX,
  type Account,
  type Invocation,
  type Key,
} from "./accounts.js";
import { check } from "./errors.js";
import { INPUT_START, type Memory } from "./memory.js";

const GROWTH = 10240;
interface Slot {
  key: Key;
  offset: number;
  capacity: number;
  index: number;
}

/** Aligned loader ABI. Duplicate metas refer to the original serialized account. */
export function serialize(ix: Invocation, state: Map<string, Account>) {
  const slots = new Map<string, Slot>();
  const markers: number[] = [];
  let size = 8;
  for (const [index, key] of ix.accounts.entries()) {
    const first = slots.get(key.address);
    if (first) {
      markers.push(first.index);
      size += 8;
      continue;
    }
    const capacity = state.get(key.address)!.data.length + GROWTH;
    slots.set(key.address, { key, offset: size, capacity, index });
    markers.push(255);
    size += 96 + Math.ceil(capacity / 8) * 8;
  }
  const start = size + 8;
  const pointers = Math.ceil((start + ix.data.length + 32) / 8) * 8;
  const input = Buffer.alloc(pointers + 8 * markers.length);
  input.writeBigUInt64LE(BigInt(markers.length));
  let pos = 8;
  for (const [i, marker] of markers.entries()) {
    input.writeBigUInt64LE(
      INPUT_START + BigInt(slots.get(ix.accounts[i].address)!.offset),
      pointers + i * 8,
    );
    input[pos] = marker;
    if (marker === 255) {
      const key = ix.accounts[i];
      const slot = slots.get(key.address)!;
      input[pos + 1] = +key.isSigner;
      input[pos + 2] = +key.isWritable;
      input[pos + 3] = +state.get(key.address)!.executable;
      input.set(publicKey(key.address), pos + 8);
      pos += 88 + Math.ceil(slot.capacity / 8) * 8;
      input.writeBigUInt64LE(U64_MAX, pos);
    }
    pos += 8;
  }
  input.writeBigUInt64LE(BigInt(ix.data.length), size);
  input.set(ix.data, start);
  input.set(publicKey(ix.programAddress), start + ix.data.length);
  function refresh(bytes: Buffer, changed?: Set<string>) {
    for (const { offset: o, key, capacity } of slots.values()) {
      if (changed && !changed.has(key.address)) continue;
      const acct = state.get(key.address)!;
      check(acct.data.length <= capacity, "InvalidRealloc");
      bytes.set(publicKey(acct.owner), o + 40);
      bytes.writeBigUInt64LE(acct.lamports, o + 72);
      const old = Number(bytes.readBigUInt64LE(o + 80));
      bytes.writeBigUInt64LE(BigInt(acct.data.length), o + 80);
      bytes.set(acct.data, o + 88);
      if (old > acct.data.length)
        bytes.fill(
          0,
          o + 88 + acct.data.length,
          o + 88 + Math.min(old, capacity),
        );
    }
  }
  // Apply writes before a CPI and again at return. The nested invocation becomes
  // the new baseline, so the caller can never take credit for the callee's owner.
  function apply(bytes: Buffer) {
    let delta = 0n;
    for (const { offset: o, key, capacity } of slots.values()) {
      const acct = state.get(key.address)!;
      const owner = address(bytes.subarray(o + 40, o + 72));
      const lamports = bytes.readBigUInt64LE(o + 72);
      const len = Number(bytes.readBigUInt64LE(o + 80));
      check(len <= capacity && len <= MAX_DATA, "InvalidRealloc");
      const data = bytes.subarray(o + 88, o + 88 + len);
      const owned = acct.owner === ix.programAddress;
      if (lamports !== acct.lamports) {
        check(key.isWritable, "ReadonlyLamportChange");
        check(owned || lamports > acct.lamports, "ExternalAccountLamportSpend");
        delta += lamports - acct.lamports;
        acct.lamports = lamports;
      }
      if (!data.equals(acct.data)) {
        check(key.isWritable, "ReadonlyDataModified");
        check(owned, "ExternalAccountDataModified");
        acct.data = new Uint8Array(data);
      }
      if (owner !== acct.owner) {
        check(
          key.isWritable && owned && !acct.data.some(Boolean),
          "ModifiedProgramId",
        );
        acct.owner = owner;
      }
    }
    check(delta === 0n, "UnbalancedInstruction");
  }
  refresh(input);
  return {
    input,
    metadata: {
      dataAddress: INPUT_START + BigInt(start),
      dataLength: BigInt(ix.data.length),
      accountPointers: INPUT_START + BigInt(pointers),
      accountCount: BigInt(markers.length),
    },
    apply,
    refresh,
    slots,
  };
}

export function readBytes(memory: Memory, pointer: bigint, length: bigint) {
  return length === 0n ? Buffer.alloc(0) : memory.view(pointer, Number(length));
}
export function readSlices(
  memory: Memory,
  ptr: bigint,
  count: bigint,
  max = 16,
) {
  check(count <= max, "InvalidLength");
  return Array.from({ length: Number(count) }, (_, i) => {
    const p = ptr + 16n * BigInt(i);
    return readBytes(memory, memory.load(p), memory.load(p + 8n));
  });
}

/** Decode the C SolInstruction or Rust StableInstruction used by invoke_signed. */
export function readInvocation(
  memory: Memory,
  p: bigint,
  rust: boolean,
): Invocation {
  const programAddress = address(
    memory.view(rust ? p + 48n : memory.load(p), 32),
  );
  const metas = memory.load(rust ? p : p + 8n);
  const count = memory.load(p + 16n);
  const len = memory.load(p + (rust ? 40n : 32n));
  check(count <= 255n && len <= 10240n, "InvalidInstructionData");
  const data = Buffer.from(readBytes(memory, memory.load(p + 24n), len));
  const accounts = Array.from({ length: Number(count) }, (_, i) => {
    const at = metas + (rust ? 34n : 16n) * BigInt(i);
    const pubkey = address(memory.view(rust ? at : memory.load(at), 32));
    const [first, second] = memory.view(at + (rust ? 32n : 8n), 2);
    check(first <= 1 && second <= 1, "InvalidArgument");
    return {
      address: pubkey,
      isSigner: !!(rust ? first : second),
      isWritable: !!(rust ? second : first),
    };
  });
  return { programAddress, accounts, data };
}
