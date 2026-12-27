import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { check, SvmError } from "./errors.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM =
  "ComputeBudget111111111111111111111111111111";
export const BPF_LOADER = "BPFLoader2111111111111111111111111111111111";
export const NATIVE_LOADER = "NativeLoader1111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const LOOKUP_TABLE_PROGRAM =
  "AddressLookupTab1e1111111111111111111111111";
export const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";
export const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111";
export const INSTRUCTIONS_SYSVAR =
  "Sysvar1nstructions1111111111111111111111111";
export const SYSVAR_OWNER = "Sysvar1111111111111111111111111111111111111";
export const NATIVE_MINT = "So11111111111111111111111111111111111111112";
export const NATIVE_MINT_2022 = "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP";
export const EPOCH_SCHEDULE_SYSVAR =
  "SysvarEpochSchedu1e111111111111111111111111";
export const LAST_RESTART_SLOT_SYSVAR =
  "SysvarLastRestartS1ot1111111111111111111111";
export const SYSVARS = [
  CLOCK_SYSVAR,
  RENT_SYSVAR,
  INSTRUCTIONS_SYSVAR,
  EPOCH_SCHEDULE_SYSVAR,
  LAST_RESTART_SLOT_SYSVAR,
];
export const MAX_DATA = 10 * 1024 * 1024;
export const U64_MAX = (1n << 64n) - 1n;

export interface Account {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
  executable: boolean;
}
export type AccountInput = Pick<Account, "lamports"> & Partial<Account>;
export interface AccountMeta {
  address: string;
  isSigner?: boolean;
  isWritable?: boolean;
  /** Solana Kit AccountRole. Bit 0 is writable and bit 1 is signer. */
  role?: number;
}
export type ReadonlyBytes = Omit<
  Uint8Array,
  "copyWithin" | "fill" | "reverse" | "set" | "sort"
>;
export interface SolanaInstruction {
  programAddress: string;
  accounts?: readonly AccountMeta[];
  data?: ReadonlyBytes;
}
export interface LocalTransaction {
  instructions: readonly SolanaInstruction[];
  /** Addresses authorized by the local caller for this fixture. */
  signers?: readonly string[];
  feePayer?: string;
  recentBlockhash?: string;
}
export interface Key {
  address: string;
  isSigner: boolean;
  isWritable: boolean;
}
export interface Invocation {
  programAddress: string;
  accounts: Key[];
  data: Buffer;
}
export interface Clock {
  slot: bigint;
  epochStartTimestamp: bigint;
  epoch: bigint;
  leaderScheduleEpoch: bigint;
  unixTimestamp: bigint;
}
export function address(bytes: Uint8Array) {
  check(bytes.length === 32, "InvalidAddress");
  return base58.encode(bytes);
}
export function publicKey(key: string): Uint8Array {
  try {
    if (typeof key === "string" && key.length >= 32 && key.length <= 44) {
      const bytes = base58.decode(key);
      if (bytes.length === 32) return bytes;
    }
  } catch {}
  throw new SvmError(
    "InvalidAddress",
    `Expected a base58 public key, got ${key}`,
  );
}
export function u64(n: bigint) {
  check(typeof n === "bigint" && n >= 0n && n <= U64_MAX, "ArithmeticOverflow");
  return n;
}
export function account(input: AccountInput = { lamports: 0n }): Account {
  const {
    owner = SYSTEM_PROGRAM,
    lamports,
    data = new Uint8Array(),
    executable = false,
  } = input;
  publicKey(owner);
  check(
    data instanceof Uint8Array && data.length <= MAX_DATA,
    "InvalidAccountData",
  );
  check(typeof executable === "boolean", "InvalidAccountData");
  return {
    owner,
    lamports: u64(lamports),
    data: new Uint8Array(data),
    executable,
  };
}
export function createProgramAddress(
  seeds: readonly Uint8Array[],
  programAddress: string,
) {
  check(
    seeds.length <= 16 && seeds.every((s) => s.length <= 32),
    "MaxSeedLengthExceeded",
  );
  const key = sha256(
    Buffer.concat([
      ...seeds,
      publicKey(programAddress),
      Buffer.from("ProgramDerivedAddress"),
    ]),
  );
  let onCurve = true;
  try {
    ed25519.Point.fromBytes(key, true);
  } catch {
    onCurve = false;
  }
  check(!onCurve, "InvalidSeeds");
  return address(key);
}
export function findProgramAddress(
  seeds: readonly Uint8Array[],
  programAddress: string,
): [string, number] {
  for (let bump = 255; bump >= 0; bump--) {
    try {
      return [
        createProgramAddress([...seeds, Uint8Array.of(bump)], programAddress),
        bump,
      ];
    } catch (e) {
      if (!(e instanceof SvmError && e.code === "InvalidSeeds")) throw e;
    }
  }
  throw new SvmError("InvalidSeeds");
}
export function associatedTokenAddress(
  owner: string,
  mint: string,
  tokenProgram = TOKEN_PROGRAM,
) {
  return findProgramAddress(
    [publicKey(owner), publicKey(tokenProgram), publicKey(mint)],
    ASSOCIATED_TOKEN_PROGRAM,
  )[0];
}
export function createWithSeed(base: string, seed: Uint8Array, owner: string) {
  check(seed.length <= 32, "MaxSeedLengthExceeded");
  check(
    !Buffer.from(publicKey(owner))
      .subarray(11)
      .equals(Buffer.from("ProgramDerivedAddress")),
    "IllegalOwner",
  );
  return address(
    sha256(Buffer.concat([publicKey(base), seed, publicKey(owner)])),
  );
}
export function clockBytes(clock: Clock) {
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(clock.slot);
  data.writeBigInt64LE(clock.epochStartTimestamp, 8);
  data.writeBigUInt64LE(clock.epoch, 16);
  data.writeBigUInt64LE(clock.leaderScheduleEpoch, 24);
  data.writeBigInt64LE(clock.unixTimestamp, 32);
  return data;
}
export function rentBytes(rate: bigint) {
  const data = Buffer.alloc(24);
  data.writeBigUInt64LE(rate);
  data.writeDoubleLE(1, 8);
  data[16] = 50;
  return data;
}

/** Sysvar accounts are packed, while direct syscalls return aligned Rust structs. */
export function packedSysvar(key: string, data: Buffer) {
  if (key === RENT_SYSVAR) return data.subarray(0, 17);
  if (key === EPOCH_SCHEDULE_SYSVAR)
    return Buffer.concat([data.subarray(0, 17), data.subarray(24)]);
  return data;
}
