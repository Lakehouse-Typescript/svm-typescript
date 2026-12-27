import {
  address,
  createWithSeed,
  MAX_DATA,
  publicKey,
  SYSTEM_PROGRAM,
  u64,
  type Account,
  type Invocation,
  type SolanaInstruction,
} from "./accounts.js";
import { check, SvmError } from "./errors.js";

export function transfer(
  from: string,
  to: string,
  lamports: bigint,
): SolanaInstruction {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(u64(lamports), 4);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from, role: 3 },
      { address: to, role: 1 },
    ],
    data,
  };
}
export function createAccount(
  from: string,
  to: string,
  lamports: bigint,
  space: number,
  owner: string,
): SolanaInstruction {
  const data = Buffer.alloc(52);
  data.writeBigUInt64LE(u64(lamports), 4);
  data.writeBigUInt64LE(u64(BigInt(space)), 12);
  data.set(publicKey(owner), 20);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from, role: 3 },
      { address: to, role: 3 },
    ],
    data,
  };
}

export function processSystem(
  ix: Invocation,
  accounts: Map<string, Account>,
  log: (line: string) => void,
) {
  const { data, accounts: keys } = ix;
  let cursor = 0;
  function take(length: number) {
    check(cursor + length <= data.length, "InvalidInstructionData");
    const part = data.subarray(cursor, cursor + length);
    cursor += length;
    return part;
  }
  const amount = () => take(8).readBigUInt64LE();
  const key = () => address(take(32));
  function seed() {
    const bytes = take(Number(amount()));
    check(
      Buffer.from(bytes.toString()).equals(bytes),
      "InvalidInstructionData",
    );
    return bytes;
  }
  function writable(i: number) {
    check(keys[i], "NotEnoughAccountKeys");
    check(keys[i].isWritable, "ReadonlyAccount");
    return accounts.get(keys[i].address)!;
  }
  function signed(signer: string) {
    check(
      keys.some((k) => k.address === signer && k.isSigner),
      "MissingRequiredSignature",
    );
  }
  function move(n: bigint, to: number, base?: string) {
    const source = writable(0),
      dest = writable(to);
    signed(base ?? keys[0].address);
    check(!source.data.length, "InvalidArgument");
    check(source.owner === SYSTEM_PROGRAM, "ExternalAccountLamportSpend");
    if (source.lamports < n) {
      log(`Transfer: insufficient lamports ${source.lamports}, need ${n}`);
      throw new SvmError(
        "InsufficientFunds",
        "custom program error: 0x1",
        undefined,
        1n,
      );
    }
    source.lamports -= n;
    dest.lamports = u64(dest.lamports + n);
  }
  function assign(i: number, owner: string, base?: string) {
    const dest = writable(i);
    if (dest.owner === owner) return;
    signed(base ?? keys[i].address);
    check(
      dest.owner === SYSTEM_PROGRAM && !dest.data.some(Boolean),
      "ModifiedProgramId",
    );
    dest.owner = owner;
  }
  function allocate(i: number, space: bigint, base?: string) {
    const dest = writable(i);
    signed(base ?? keys[i].address);
    check(
      !dest.data.length && dest.owner === SYSTEM_PROGRAM,
      "AccountAlreadyInUse",
    );
    check(space <= MAX_DATA, "InvalidAccountDataLength");
    dest.data = new Uint8Array(Number(space));
  }
  function derived(i: number, base: string, bytes: Buffer, owner: string) {
    check(
      keys[i]?.address === createWithSeed(base, bytes, owner),
      "AddressWithSeedMismatch",
    );
  }
  const op = take(4).readUInt32LE();
  switch (op) {
    case 0:
    case 3: {
      const base = op === 3 ? key() : undefined,
        bytes = base ? seed() : undefined;
      const n = amount(),
        space = amount(),
        owner = key();
      if (base) derived(1, base, bytes!, owner);
      check(writable(1).lamports === 0n, "AccountAlreadyInUse");
      allocate(1, space, base);
      assign(1, owner, base);
      move(n, 1);
      break;
    }
    case 1:
      assign(0, key());
      break;
    case 2:
      move(amount(), 1);
      break;
    case 8:
      allocate(0, amount());
      break;
    case 9:
    case 10: {
      const base = key(),
        bytes = seed(),
        space = op === 9 ? amount() : undefined,
        owner = key();
      derived(0, base, bytes, owner);
      if (space !== undefined) allocate(0, space, base);
      assign(0, owner, base);
      break;
    }
    case 11: {
      const n = amount(),
        bytes = seed(),
        owner = key();
      check(keys[1]?.isSigner, "MissingRequiredSignature");
      const base = keys[1].address;
      derived(0, base, bytes, owner);
      move(n, 2, base);
      break;
    }
    default:
      throw new SvmError(
        "UnsupportedSystemInstruction",
        `System instruction ${op}`,
      );
  }
}
