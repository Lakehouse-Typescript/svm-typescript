import { recoverKey } from "./precompiles.js";
import {
  packedSysvar,
  EPOCH_SCHEDULE_SYSVAR,
  LAST_RESTART_SLOT_SYSVAR,
} from "./accounts.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  address,
  createProgramAddress,
  publicKey,
  CLOCK_SYSVAR,
  RENT_SYSVAR,
  type Account,
  type Invocation,
} from "./accounts.js";
import {
  readBytes,
  readInvocation,
  readSlices,
  type serialize,
} from "./abi.js";
import { check, SvmError } from "./errors.js";
import { HEAP_START, INPUT_START } from "./memory.js";
import type { Syscall } from "./vm.js";

export interface ReturnData {
  programAddress: string;
  data: Uint8Array;
}
export interface Environment {
  accounts: Map<string, Account>;
  heapSize: number;
  sysvars: Map<string, Buffer>;
  log: (message: string) => void;
  returnData?: ReturnData;
  sibling: (index: number) => Invocation | undefined;
  invoke: (ix: Invocation) => void;
}
const utf8 = new TextDecoder("utf-8", { fatal: true });
const memoryCost = (n: bigint) => Math.max(10, Number(n / 250n));
export function syscalls(
  env: Environment,
  ix: Invocation,
  abi: ReturnType<typeof serialize>,
  depth: number,
): Record<string, Syscall> {
  const { log, accounts } = env;
  let heap = HEAP_START;
  const sysvar =
    (id: string): Syscall =>
    (m, t, p) => {
      const data = env.sysvars.get(id)!;
      t.consume(100 + data.length);
      check(p < INPUT_START, "InvalidPointer");
      m.view(p, data.length, true).set(data);
      return 0n;
    };
  const hash =
    (algorithm: typeof sha256 | typeof keccak_256 | typeof blake3): Syscall =>
    (m, t, p, n, out) => {
      t.consume(85);
      const h = algorithm.create();
      for (const bytes of readSlices(m, p, n, 20000)) {
        t.consume(Math.max(10, Math.floor(bytes.length / 2)));
        h.update(bytes);
      }
      m.view(out, 32, true).set(h.digest());
      return 0n;
    };
  const pda =
    (search: boolean): Syscall =>
    (m, t, p, n, id, out, bumpOut) => {
      const seeds = readSlices(m, p, n);
      const program = address(m.view(id, 32));
      for (let bump = 255; bump >= (search ? 1 : 255); bump--) {
        t.consume(1500);
        try {
          const key = createProgramAddress(
            search ? [...seeds, Uint8Array.of(bump)] : seeds,
            program,
          );
          m.view(out, 32, true).set(publicKey(key));
          if (search) m.store(bumpOut, BigInt(bump), 1);
          return 0n;
        } catch (e) {
          if (!(e instanceof SvmError && e.code === "InvalidSeeds")) throw e;
        }
      }
      return 1n;
    };
  const invoke =
    (rust: boolean): Syscall =>
    (m, t, p, infos, count, seeds, n) => {
      t.consume(946);
      const inner = readInvocation(m, p, rust);
      check(count <= 255n && n <= 16n, "InvalidLength");
      check(
        infos + count * (rust ? 48n : 56n) < INPUT_START,
        "InvalidAccountInfo",
      );
      t.consume(Number((count * 80n) / 250n));
      t.consume(
        Math.floor(inner.data.length / 250) +
          Math.floor((inner.accounts.length * 34) / 250),
      );
      const signers = new Set<string>();
      for (let i = 0n; i < n; i++) {
        const v = seeds + 16n * i;
        signers.add(
          createProgramAddress(
            readSlices(m, m.load(v), m.load(v + 8n)),
            ix.programAddress,
          ),
        );
      }
      check(abi.slots.has(inner.programAddress), "MissingAccount");
      const lengths = new Map<string, bigint>();
      for (let i = 0n; i < count; i++) {
        const info = infos + i * (rust ? 48n : 56n);
        const name = address(m.view(m.load(info), 32));
        const slot = abi.slots.get(name);
        if (!slot) continue;
        const base = INPUT_START + BigInt(slot.offset);
        const data = rust ? m.load(info + 16n) + 24n : info + 24n;
        const lamports = rust ? m.load(info + 8n) + 24n : info + 8n;
        check(
          m.load(info) === base + 8n &&
            m.load(data) === base + 88n &&
            m.load(lamports) === base + 72n &&
            m.load(info + (rust ? 24n : 32n)) === base + 40n,
          "InvalidAccountInfo",
        );
        lengths.set(name, rust ? data + 8n : info + 16n);
      }
      const merged = new Map<string, (typeof inner.accounts)[number]>();
      for (const k of inner.accounts) {
        const outer = abi.slots.get(k.address)?.key;
        check(
          outer && lengths.has(k.address),
          "MissingAccount",
          `Missing CPI account ${k.address}`,
        );
        check(
          (!k.isWritable || outer.isWritable) &&
            (!k.isSigner || outer.isSigner || signers.has(k.address)),
          "PrivilegeEscalation",
        );
        const key = merged.get(k.address) ?? k;
        key.isSigner ||= k.isSigner;
        key.isWritable ||= k.isWritable;
        merged.set(k.address, key);
      }
      inner.accounts = inner.accounts.map((k) => merged.get(k.address)!);
      const bytes = m.view(INPUT_START, abi.input.length, true);
      abi.apply(bytes);
      for (const name of merged.keys())
        t.consume(Math.floor(accounts.get(name)!.data.length / 250));
      env.invoke(inner);
      const changed = new Set<string>();
      for (const [name, key] of merged) {
        if (!key.isWritable) continue;
        changed.add(name);
        const ptr = lengths.get(name)!;
        check(ptr < INPUT_START, "InvalidAccountInfo");
        m.store(ptr, BigInt(accounts.get(name)!.data.length));
      }
      abi.refresh(bytes, changed);
      return 0n;
    };
  const move: Syscall = (m, t, dst, src, n) => {
    t.consume(memoryCost(n));
    if (n) m.view(dst, Number(n), true).set(readBytes(m, src, n));
    return 0n;
  };
  return {
    abort: () => {
      throw new SvmError("ProgramFailedToComplete", "Program aborted");
    },
    sol_panic_: (m, t, p, n, line, col) => {
      t.consume(Number(n));
      throw new SvmError(
        "ProgramFailedToComplete",
        `Panic at ${readBytes(m, p, n).toString()}:${line}:${col}`,
      );
    },
    sol_log_: (m, t, p, n) => {
      t.consume(Math.max(100, Number(n)));
      log("Program log: " + utf8.decode(readBytes(m, p, n)));
      return 0n;
    },
    sol_log_64_: (_m, t, ...args) => {
      t.consume(100);
      log("Program log: " + args.map((v) => "0x" + v.toString(16)).join(", "));
      return 0n;
    },
    sol_log_compute_units_: (_m, t) => {
      t.consume(100);
      log(`Program consumption: ${t.limit - t.used} units remaining`);
      return 0n;
    },
    sol_log_pubkey: (m, t, p) => {
      t.consume(100);
      log("Program log: " + address(m.view(p, 32)));
      return 0n;
    },
    sol_log_data: (m, t, p, n) => {
      t.consume(100 + 100 * Number(n));
      const fields = readSlices(m, p, n, 14000);
      t.consume(fields.reduce((total, a) => total + a.length, 0));
      log("Program data: " + fields.map((a) => a.toString("base64")).join(" "));
      return 0n;
    },
    sol_alloc_free_: (_m, _t, size, free) => {
      if (free) return 0n;
      const ptr = (heap + 7n) & ~7n;
      if (ptr + size > HEAP_START + BigInt(env.heapSize)) return 0n;
      heap = ptr + size;
      return ptr;
    },
    sol_memmove_: move,
    sol_memcpy_: (m, t, dst, src, n, d, e) => {
      check(dst + n <= src || src + n <= dst, "CopyOverlapping");
      return move(m, t, dst, src, n, d, e);
    },
    sol_memset_: (m, t, dst, val, n) => {
      t.consume(memoryCost(n));
      if (n) m.view(dst, Number(n), true).fill(Number(val & 255n));
      return 0n;
    },
    sol_memcmp_: (m, t, a, b, n, out) => {
      t.consume(memoryCost(n));
      const x = readBytes(m, a, n),
        y = readBytes(m, b, n);
      let diff = 0;
      for (let i = 0; i < x.length && !diff; i++) diff = x[i] - y[i];
      m.store(out, BigInt(diff), 4);
      return 0n;
    },
    sol_create_program_address: pda(false),
    sol_try_find_program_address: pda(true),
    sol_sha256: hash(sha256),
    sol_keccak256: hash(keccak_256),
    sol_blake3: hash(blake3),
    sol_secp256k1_recover: (m, t, hash, id, sig, out) => {
      t.consume(25000);
      if (id > 3n) return 2n;
      const digest = m.view(hash, 32),
        signature = m.view(sig, 64);
      let key: Uint8Array;
      try {
        key = recoverKey(digest, signature, Number(id));
      } catch {
        return 3n;
      }
      m.view(out, 64, true).set(key);
      return 0n;
    },
    sol_get_processed_sibling_instruction: (
      m,
      t,
      index,
      meta,
      id,
      data,
      keys,
    ) => {
      t.consume(100);
      const prior = env.sibling(Number(index));
      if (!prior) return 0n;
      const size = BigInt(prior.data.length),
        count = BigInt(prior.accounts.length);
      if (m.load(meta) === size && m.load(meta + 8n) === count) {
        m.view(id, 32, true).set(publicKey(prior.programAddress));
        if (size) m.view(data, Number(size), true).set(prior.data);
        for (const [i, k] of prior.accounts.entries()) {
          const bytes = m.view(keys + 34n * BigInt(i), 34, true);
          bytes.set(publicKey(k.address));
          bytes[32] = +k.isSigner;
          bytes[33] = +k.isWritable;
        }
      } else {
        m.store(meta, size);
        m.store(meta + 8n, count);
      }
      return 1n;
    },
    sol_get_epoch_schedule_sysvar: sysvar(EPOCH_SCHEDULE_SYSVAR),
    sol_get_last_restart_slot: sysvar(LAST_RESTART_SLOT_SYSVAR),
    sol_get_clock_sysvar: sysvar(CLOCK_SYSVAR),
    sol_get_rent_sysvar: sysvar(RENT_SYSVAR),
    sol_get_sysvar: (m, t, id, dst, offset, len) => {
      t.consume(100 + memoryCost(len));
      const key = address(m.view(id, 32));
      const aligned = env.sysvars.get(key);
      if (!aligned) return 2n;
      const data = packedSysvar(key, aligned);
      if (offset + len > data.length) return 1n;
      check(dst < INPUT_START, "InvalidPointer");
      m.view(dst, Number(len), true).set(
        data.subarray(Number(offset), Number(offset + len)),
      );
      return 0n;
    },
    sol_get_stack_height: (_m, t) => {
      t.consume(100);
      return BigInt(depth);
    },
    sol_remaining_compute_units: (_m, t) => {
      t.consume(100);
      return BigInt(t.limit - t.used);
    },
    sol_set_return_data: (m, t, p, n) => {
      t.consume(100 + Number(n / 250n));
      check(n <= 1024n, "ReturnDataTooLarge");
      env.returnData = {
        programAddress: ix.programAddress,
        data: new Uint8Array(readBytes(m, p, n)),
      };
      return 0n;
    },
    sol_get_return_data: (m, t, p, n, id) => {
      t.consume(100);
      const ret = env.returnData;
      if (!ret) return 0n;
      const len = Math.min(ret.data.length, Number(n));
      if (len) {
        t.consume(Math.floor((len + 32) / 250));
        m.view(p, len, true).set(ret.data.subarray(0, len));
        m.view(id, 32, true).set(publicKey(ret.programAddress));
      }
      return BigInt(ret.data.length);
    },
    sol_invoke_signed_rust: invoke(true),
    sol_invoke_signed_c: invoke(false),
  };
}
