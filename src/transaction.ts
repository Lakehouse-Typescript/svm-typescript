import { precompiles } from "./precompiles.js";
import { base58 } from "@scure/base";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  address,
  publicKey,
  LOOKUP_TABLE_PROGRAM,
  U64_MAX,
  COMPUTE_BUDGET_PROGRAM,
  SYSTEM_PROGRAM,
  SYSVARS,
  type ReadonlyBytes,
  type LocalTransaction,
  type Invocation,
  type Account,
  type Key,
} from "./accounts.js";
import { check, SvmError } from "./errors.js";

export interface DecodedTransaction extends LocalTransaction {
  version: "legacy" | 0;
  signature: string;
  feePayer: string;
  signers: string[];
  recentBlockhash: string;
  instructions: Invocation[];
  accountKeys: Key[];
}
export interface DecodeOptions {
  lookup?: (key: string) => Account | undefined;
  slot?: bigint;
  verifySignatures?: boolean;
}

/** Decode a serialized Solana transaction. Signatures cover the original message bytes. */
export function decodeTransaction(
  wire: ReadonlyBytes,
  options: DecodeOptions = {},
): DecodedTransaction {
  check(wire.length <= 1232, "TransactionTooLarge");
  const buffer = Buffer.from(wire);
  let cursor = 0;
  function take(n: number) {
    check(
      cursor + n <= buffer.length,
      "InvalidTransaction",
      "Truncated transaction",
    );
    const bytes = buffer.subarray(cursor, cursor + n);
    cursor += n;
    return bytes;
  }
  const byte = () => take(1)[0];
  function length() {
    let n = 0;
    for (let i = 0; i < 3; i++) {
      const b = byte();
      check((i === 0 || b !== 0) && (i !== 2 || b < 4), "InvalidShortVec");
      n |= (b & 127) << (i * 7);
      if (!(b & 128)) return n;
    }
    throw new SvmError("InvalidShortVec");
  }
  const vector = <T>(read: () => T) => Array.from({ length: length() }, read);
  const signatures = vector(() => take(64));
  const message = buffer.subarray(cursor);
  const prefix = byte();
  check(prefix <= 128, "UnsupportedTransactionVersion");
  const version = prefix === 128 ? 0 : "legacy";
  const required = prefix === 128 ? byte() : prefix,
    readonlySigned = byte(),
    readonlyUnsigned = byte();
  const staticKeys = vector(() => address(take(32)));
  check(
    required === signatures.length &&
      required > readonlySigned &&
      required + readonlyUnsigned <= staticKeys.length,
    "InvalidHeader",
  );
  const signers = staticKeys.slice(0, required);
  if (options.verifySignatures !== false) {
    for (const [i, signature] of signatures.entries()) {
      check(
        ed25519.verify(signature, message, publicKey(signers[i]), {
          zip215: false,
        }),
        "SignatureFailure",
      );
    }
  }
  const recentBlockhash = address(take(32));
  const compiled = vector(() => ({
    id: byte(),
    indexes: take(length()),
    data: take(length()),
  }));
  const keys: Key[] = staticKeys.map((address, i) => ({
    address,
    isSigner: i < required,
    isWritable:
      i < required
        ? i < required - readonlySigned
        : i < staticKeys.length - readonlyUnsigned,
  }));
  if (version === 0) {
    const readonly: Key[] = [];
    const tables = length();
    for (let i = 0; i < tables; i++) {
      const tableKey = address(take(32)),
        table = options.lookup?.(tableKey);
      check(table, "AddressLookupTableNotFound");
      check(
        table.owner === LOOKUP_TABLE_PROGRAM,
        "InvalidAddressLookupTableOwner",
      );
      const data = Buffer.from(table.data);
      check(
        data.length >= 56 &&
          (data.length - 56) % 32 === 0 &&
          data.readUInt32LE() === 1,
        "InvalidAddressLookupTableData",
      );
      const deactivated = data.readBigUInt64LE(4);
      if (options.slot !== undefined && deactivated !== U64_MAX)
        check(options.slot <= deactivated + 512n, "AddressLookupTableNotFound");
      const active =
        options.slot !== undefined && options.slot <= data.readBigUInt64LE(12)
          ? data[20]
          : (data.length - 56) / 32;
      const writable = take(length()),
        read = take(length());
      check(writable.length + read.length > 0, "InvalidAddressLookupTableData");
      for (const indexes of [writable, read])
        for (const index of indexes) {
          check(
            index < active && 56 + (index + 1) * 32 <= data.length,
            "InvalidAddressLookupTableIndex",
          );
          const isWritable = indexes === writable;
          (isWritable ? keys : readonly).push({
            address: address(data.subarray(56 + 32 * index, 88 + 32 * index)),
            isSigner: false,
            isWritable,
          });
        }
    }
    keys.push(...readonly);
  }
  check(cursor === buffer.length, "TrailingTransactionData");
  check(keys.length <= 128, "TooManyAccountLocks");
  check(
    new Set(keys.map((k) => k.address)).size === keys.length,
    "AccountLoadedTwice",
  );
  const instructions = compiled.map(({ id, indexes, data }) => {
    check(id > 0 && id < staticKeys.length, "InvalidProgramIndex");
    return {
      programAddress: staticKeys[id],
      data,
      accounts: Array.from(indexes, (i) => {
        check(keys[i], "InvalidAccountIndex");
        return keys[i];
      }),
    };
  });
  return {
    version,
    accountKeys: keys,
    signature: base58.encode(signatures[0]),
    instructions,
    signers,
    feePayer: signers[0],
    recentBlockhash,
  };
}

export function normalize(tx: LocalTransaction, wireKeys?: Key[]) {
  check(tx.instructions.length <= 64, "MaxInstructionTraceLengthExceeded");
  const signers = new Set(tx.signers ?? []);
  for (const signer of signers) publicKey(signer);
  const keys = new Map<string, Key>();
  const programs = new Set(tx.instructions.map((i) => i.programAddress));
  function add(address: string, isSigner: boolean, isWritable: boolean) {
    publicKey(address);
    const key = keys.get(address) ?? {
      address,
      isSigner: false,
      isWritable: false,
    };
    key.isSigner ||= isSigner;
    key.isWritable ||= isWritable;
    if (
      programs.has(address) ||
      precompiles.has(address) ||
      [...SYSVARS, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM].includes(address)
    )
      key.isWritable = false;
    keys.set(address, key);
    return key;
  }
  for (const k of wireKeys ?? []) add(k.address, k.isSigner, k.isWritable);
  if (tx.feePayer !== undefined) {
    const payer = add(tx.feePayer, true, true);
    check(payer.isWritable, "InvalidAccountForFee");
  }
  const instructions: Invocation[] = tx.instructions.map((ix) => {
    add(ix.programAddress, false, false);
    check(
      (ix.accounts?.length ?? 0) <= 255 && (ix.data?.length ?? 0) <= 10240,
      "InvalidInstructionData",
    );
    const accounts = (ix.accounts ?? []).map(
      ({ address, role = 0, isSigner, isWritable }) => {
        check(
          Number.isInteger(role) && role >= 0 && role < 4,
          "InvalidAccountRole",
        );
        return add(
          address,
          isSigner ?? !!(role & 2),
          isWritable ?? !!(role & 1),
        );
      },
    );
    return {
      programAddress: ix.programAddress,
      accounts,
      data: Buffer.from(ix.data ?? []),
    };
  });
  check(keys.size <= 128, "TooManyAccountLocks");
  for (const k of keys.values())
    if (k.isSigner) check(signers.has(k.address), "MissingRequiredSignature");
  return {
    keys,
    instructions,
    signatures:
      signers.size +
      instructions.reduce(
        (n, ix) =>
          n + (precompiles.has(ix.programAddress) ? (ix.data[0] ?? 0) : 0),
        0,
      ),
  };
}

export function computeBudget(instructions: Invocation[]) {
  let limit: number | undefined,
    price = 0n,
    heapSize = 32768,
    loadedBytes = 64 * 1024 * 1024,
    defaultLimit = 0;
  const seen = new Set<number>();
  for (const ix of instructions) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM) {
      defaultLimit +=
        ix.programAddress === SYSTEM_PROGRAM ||
        precompiles.has(ix.programAddress)
          ? 3000
          : 200000;
      continue;
    }
    const { data } = ix,
      op = data[0];
    check(!seen.has(op), "DuplicateInstruction");
    seen.add(op);
    check(data.length === (op === 3 ? 9 : 5), "InvalidInstructionData");
    const value = data.readUInt32LE(1);
    switch (op) {
      case 1:
        check(
          value >= 32768 && value <= 262144 && value % 1024 === 0,
          "InvalidHeapSize",
        );
        heapSize = value;
        break;
      case 2:
        limit = value;
        break;
      case 3:
        price = data.readBigUInt64LE(1);
        break;
      case 4:
        check(value > 0, "InvalidLoadedAccountsDataSizeLimit");
        loadedBytes = Math.min(loadedBytes, value);
        break;
      default:
        throw new SvmError("InvalidInstructionData");
    }
  }
  limit = Math.min(limit ?? defaultLimit, 1_400_000);
  const priorityFee = (BigInt(limit) * price + 999999n) / 1000000n;
  return { limit, heapSize, loadedBytes, priorityFee };
}
export function instructionSysvar(instructions: Invocation[]) {
  const size = instructions.reduce(
    (n, ix) => n + 36 + 33 * ix.accounts.length + ix.data.length,
    4 + 2 * instructions.length,
  );
  check(size <= 65535, "TransactionTooLarge");
  const out = Buffer.alloc(size);
  out.writeUInt16LE(instructions.length);
  let p = 2 + instructions.length * 2;
  for (const [i, ix] of instructions.entries()) {
    out.writeUInt16LE(p, 2 + i * 2);
    p = out.writeUInt16LE(ix.accounts.length, p);
    for (const k of ix.accounts) {
      out[p++] = +k.isSigner + 2 * +k.isWritable;
      out.set(publicKey(k.address), p);
      p += 32;
    }
    out.set(publicKey(ix.programAddress), p);
    p += 32;
    p = out.writeUInt16LE(ix.data.length, p);
    out.set(ix.data, p);
    p += ix.data.length;
  }
  return out;
}
