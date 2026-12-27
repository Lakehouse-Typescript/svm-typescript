import { verifyPrecompile, precompiles } from "./precompiles.js";
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  packedSysvar,
  NATIVE_MINT,
  NATIVE_MINT_2022,
  SYSVARS,
  EPOCH_SCHEDULE_SYSVAR,
  LAST_RESTART_SLOT_SYSVAR,
  account,
  address,
  publicKey,
  clockBytes,
  rentBytes,
  SYSTEM_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  MEMO_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
  BPF_LOADER,
  NATIVE_LOADER,
  CLOCK_SYSVAR,
  RENT_SYSVAR,
  INSTRUCTIONS_SYSVAR,
  SYSVAR_OWNER,
  MAX_DATA,
  u64,
  type Account,
  type ReadonlyBytes,
  type AccountInput,
  type LocalTransaction,
  type Invocation,
  type Clock,
} from "./accounts.js";
import { serialize } from "./abi.js";
import { loadElf, loadRaw, type Executable } from "./elf.js";
import { check, asError, SvmError } from "./errors.js";
import type { SbpfVersion } from "./instructions.js";
import { Meter } from "./memory.js";
import { syscalls, type Environment, type ReturnData } from "./syscalls.js";
import { processSystem } from "./system.js";
import {
  normalize,
  decodeTransaction,
  computeBudget,
  instructionSysvar,
} from "./transaction.js";
import { execute, type TraceStep } from "./vm.js";

const bundled = new Map([
  [TOKEN_PROGRAM, "spl_token-3.5.0.so"],
  [TOKEN_2022_PROGRAM, "spl_token_2022-11.0.0.so"],
  [ASSOCIATED_TOKEN_PROGRAM, "spl_associated_token_account-1.1.1.so"],
  [MEMO_PROGRAM, "spl_memo-4.0.0.so"],
]);
const binaries = new Map<string, Buffer>();
const compiled = new Map<string, Executable>();
export interface SvmOptions {
  /** Load the packaged SPL programs on first use. */
  splPrograms?: boolean;
  feePerSignature?: bigint;
  rentPerByte?: bigint;
  checkRent?: boolean;
  clock?: Partial<Clock>;
}
export interface RunOptions {
  trace?: (
    step: TraceStep & { programAddress: string; stackHeight: number },
  ) => void;
}
interface Receipt {
  instructionIndex?: number;
  signature?: string;
  unitsConsumed: number;
  fee: bigint;
  logs: string[];
  returnData?: ReturnData;
  postAccounts: Map<string, Account | null>;
  innerInstructions: {
    index: number;
    stackHeight: number;
    instruction: Invocation;
  }[];
}
export type TransactionResult = Receipt &
  ({ ok: true; error?: never } | { ok: false; error: SvmError });
export type TransactionInput = LocalTransaction | ReadonlyBytes;

/** Deterministic in-memory bank. Each transaction executes on a private working set. */
export class SVM {
  private accounts = new Map<string, Account>();
  private programs = new Map<string, Executable>();
  private history = new Map<string, bigint>();
  private hashes = new Map<string, bigint>();
  private height = 0n;
  private latest = "";
  private running = false;
  private clock: Clock;
  private readonly rate: bigint;
  private readonly fee: bigint;
  private readonly checkRent: boolean;
  private readonly spl: boolean;
  constructor(options: SvmOptions = {}) {
    this.rate = u64(options.rentPerByte ?? 2575n);
    this.fee = u64(options.feePerSignature ?? 5000n);
    this.checkRent = options.checkRent ?? true;
    this.spl = options.splPrograms ?? true;
    this.clock = {
      slot: 0n,
      epoch: 0n,
      epochStartTimestamp: 0n,
      leaderScheduleEpoch: 0n,
      unixTimestamp: 0n,
      ...options.clock,
    };
    this.setClock(this.clock);
    this.block();
  }
  private idle() {
    check(!this.running, "TransactionInProgress");
  }
  private block() {
    this.latest = address(
      sha256(Buffer.from("svm-typescript/block/" + this.height)),
    );
    this.hashes.set(this.latest, this.height);
    for (const cache of [this.hashes, this.history])
      for (const [k, h] of cache) if (h + 150n < this.height) cache.delete(k);
  }
  latestBlockhash() {
    return this.latest;
  }
  advanceBlock(slots = 1n) {
    this.idle();
    check(slots > 0n, "InvalidArgument");
    this.setClock({ slot: this.clock.slot + slots });
    this.height += slots;
    this.block();
    return this.latest;
  }
  getClock() {
    return { ...this.clock };
  }
  setClock(update: Partial<Clock>) {
    this.idle();
    const clock = { ...this.clock, ...update };
    clockBytes(clock);
    this.clock = clock;
  }
  minimumBalanceForRentExemption(space: number) {
    check(
      Number.isInteger(space) && space >= 0 && space <= MAX_DATA,
      "InvalidAccountDataLength",
    );
    return u64((128n + BigInt(space)) * this.rate);
  }
  private sysvars() {
    const schedule = Buffer.alloc(40);
    schedule.writeBigUInt64LE(432000n);
    schedule.writeBigUInt64LE(432000n, 8);
    schedule[16] = 1;
    schedule.writeBigUInt64LE(14n, 24);
    schedule.writeBigUInt64LE(524256n, 32);
    return new Map([
      [CLOCK_SYSVAR, clockBytes(this.clock)],
      [RENT_SYSVAR, rentBytes(this.rate)],
      [EPOCH_SCHEDULE_SYSVAR, schedule],
      [LAST_RESTART_SLOT_SYSVAR, Buffer.alloc(8)],
    ]);
  }
  addNativeMints() {
    const data = new Uint8Array(82);
    data[44] = 9;
    data[45] = 1;
    for (const [id, owner] of [
      [NATIVE_MINT, TOKEN_PROGRAM],
      [NATIVE_MINT_2022, TOKEN_2022_PROGRAM],
    ]) {
      this.setAccount(id, {
        lamports: this.minimumBalanceForRentExemption(82),
        owner,
        data,
      });
    }
  }
  private lookup(key: string): Account | undefined {
    const custom = this.accounts.get(key);
    if (custom) return custom;
    if (
      precompiles.has(key) ||
      [SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM].includes(key)
    )
      return account({ lamports: 1n, owner: NATIVE_LOADER, executable: true });
    if (SYSVARS.includes(key) && key !== INSTRUCTIONS_SYSVAR) {
      const data = packedSysvar(key, this.sysvars().get(key)!);
      return account({ lamports: 1n, owner: SYSVAR_OWNER, data });
    }
    const file = this.spl && bundled.get(key);
    if (file) {
      if (!binaries.has(key))
        binaries.set(
          key,
          readFileSync(new URL("../programs/" + file, import.meta.url)),
        );
      const data = binaries.get(key)!;
      return {
        owner: BPF_LOADER,
        data,
        executable: true,
        lamports: this.minimumBalanceForRentExemption(data.length),
      };
    }
  }
  getAccount(key: string) {
    publicKey(key);
    const value = this.lookup(key);
    return value ? account(value) : undefined;
  }
  getBalance(key: string) {
    return this.getAccount(key)?.lamports ?? 0n;
  }
  setAccount(key: string, value: AccountInput) {
    this.idle();
    publicKey(key);
    check(
      !precompiles.has(key) &&
        ![SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, ...SYSVARS].includes(key),
      "ReservedAccount",
    );
    const next = account(value);
    if (next.executable) {
      check(next.owner === BPF_LOADER, "InvalidProgramForExecution");
      this.programs.set(key, loadElf(next.data));
    } else this.programs.delete(key);
    this.accounts.set(key, next);
  }
  airdrop(key: string, lamports: bigint) {
    this.idle();
    const current = this.getAccount(key) ?? account();
    check(!current.executable, "ExecutableAccount");
    current.lamports = u64(current.lamports + u64(lamports));
    this.setAccount(key, current);
    return current.lamports;
  }
  addProgram(key: string, elf: Uint8Array) {
    this.setAccount(key, {
      executable: true,
      owner: BPF_LOADER,
      data: elf,
      lamports: this.minimumBalanceForRentExemption(elf.length),
    });
  }
  addRawProgram(key: string, text: Uint8Array, version: SbpfVersion = 0) {
    const p = loadRaw(text, version);
    this.setAccount(key, {
      lamports: this.minimumBalanceForRentExemption(text.length),
      data: text,
      owner: BPF_LOADER,
    });
    this.accounts.get(key)!.executable = true;
    this.programs.set(key, p);
  }
  private program(key: string) {
    if (this.programs.has(key)) return this.programs.get(key)!;
    check(
      this.spl && bundled.has(key) && !this.accounts.has(key),
      "InvalidProgramForExecution",
      `Unknown program ${key}`,
    );
    if (!compiled.has(key)) compiled.set(key, loadElf(this.lookup(key)!.data));
    return compiled.get(key)!;
  }
  /** Fork account state, blockhashes and replay history at the current block. */
  fork() {
    const bank = new SVM({
      rentPerByte: this.rate,
      feePerSignature: this.fee,
      splPrograms: this.spl,
      checkRent: this.checkRent,
      clock: this.clock,
    });
    bank.height = this.height;
    bank.latest = this.latest;
    bank.hashes = new Map(this.hashes);
    bank.history = new Map(this.history);
    bank.accounts = new Map(this.accounts);
    bank.programs = new Map(this.programs);
    return bank;
  }
  simulateTransaction(tx: TransactionInput, options: RunOptions = {}) {
    return this.run(tx, false, options);
  }
  sendTransaction(tx: TransactionInput, options: RunOptions = {}) {
    return this.run(tx, true, options);
  }
  private run(
    input: TransactionInput,
    commit: boolean,
    options: RunOptions,
  ): TransactionResult {
    this.idle();
    this.running = true;
    const result: Receipt = {
      fee: 0n,
      logs: [],
      postAccounts: new Map(),
      unitsConsumed: 0,
      innerInstructions: [],
    };
    let error: SvmError | undefined,
      meter: Meter | undefined,
      feePayer: string | undefined,
      charged: Account | undefined,
      accepted = false;
    let logSize = 0;
    const log = (message: string) => {
      if (logSize >= 10000) return;
      logSize += Buffer.byteLength(message);
      result.logs.push(logSize >= 10000 ? "Log truncated" : message);
    };
    try {
      let wireKeys:
        ReturnType<typeof decodeTransaction>["accountKeys"] | undefined;
      let tx: LocalTransaction;
      if (!("instructions" in input)) {
        const decoded = decodeTransaction(input, {
          lookup: (k) => this.lookup(k),
          slot: this.clock.slot,
        });
        result.signature = decoded.signature;
        check(!this.history.has(decoded.signature), "AlreadyProcessed");
        wireKeys = decoded.accountKeys;
        tx = decoded;
      } else tx = input;
      if (tx.recentBlockhash !== undefined)
        check(this.hashes.has(tx.recentBlockhash), "BlockhashNotFound");
      const { keys, instructions, signatures } = normalize(tx, wireKeys);
      const budget = computeBudget(instructions);
      meter = new Meter(budget.limit);
      const state = new Map<string, Account>();
      let totalBytes = 0;
      for (const key of keys.values()) {
        const value = this.lookup(key.address);
        if (value) totalBytes += value.data.length + 64;
        check(
          totalBytes <= budget.loadedBytes,
          "MaxLoadedAccountsDataSizeExceeded",
        );
        if (value?.executable) key.isWritable = false;
        state.set(key.address, account(value));
      }
      const introspection = keys.has(INSTRUCTIONS_SYSVAR)
        ? instructionSysvar(instructions)
        : undefined;
      if (introspection)
        state.set(INSTRUCTIONS_SYSVAR, {
          lamports: 0n,
          owner: SYSVAR_OWNER,
          executable: false,
          data: introspection,
        });
      feePayer = tx.feePayer;
      if (feePayer !== undefined) {
        const payer = state.get(feePayer)!;
        check(
          payer.owner === SYSTEM_PROGRAM &&
            !payer.data.length &&
            payer.lamports > 0n,
          "InvalidAccountForFee",
        );
        const fee = u64(this.fee * BigInt(signatures) + budget.priorityFee);
        check(payer.lamports >= fee, "InsufficientFundsForFee");
        payer.lamports -= fee;
        check(
          !this.checkRent ||
            payer.lamports === 0n ||
            payer.lamports >= this.minimumBalanceForRentExemption(0) ||
            this.getBalance(feePayer) < this.minimumBalanceForRentExemption(0),
          "InsufficientFundsForRent",
        );
        charged = account(payer);
        result.fee = fee;
      }
      accepted = true;
      this.executeInstructions(
        instructions,
        state,
        meter,
        budget.heapSize,
        options,
        result,
        log,
        introspection,
      );
      for (const { address: key, isWritable } of keys.values()) {
        if (!isWritable) continue;
        const value = state.get(key)!;
        if (
          this.checkRent &&
          value.lamports > 0n &&
          value.lamports <
            this.minimumBalanceForRentExemption(value.data.length)
        ) {
          const before = this.lookup(key);
          check(
            before &&
              before.data.length === value.data.length &&
              before.lamports >= value.lamports &&
              before.lamports <
                this.minimumBalanceForRentExemption(before.data.length),
            "InsufficientFundsForRent",
            `Rent requirement for ${key}`,
          );
        }
        result.postAccounts.set(
          key,
          value.lamports === 0n ? null : account(value),
        );
      }
    } catch (e) {
      error = asError(e);
      result.postAccounts.clear();
      if (charged && feePayer)
        result.postAccounts.set(feePayer, charged.lamports ? charged : null);
    } finally {
      this.running = false;
    }
    result.unitsConsumed = meter?.used ?? 0;
    if (commit && accepted) {
      for (const [key, value] of result.postAccounts) {
        if (value) this.accounts.set(key, account(value));
        else this.accounts.delete(key);
      }
      if (result.signature) this.history.set(result.signature, this.height);
    }
    return error ? { ...result, ok: false, error } : { ...result, ok: true };
  }
  private executeInstructions(
    instructions: Invocation[],
    state: Map<string, Account>,
    meter: Meter,
    heapSize: number,
    options: RunOptions,
    result: Receipt,
    log: (message: string) => void,
    introspection?: Buffer,
  ) {
    let index = 0;
    const initialSize = Array.from(state.values()).reduce(
      (sum, a) => sum + a.data.length,
      0,
    );
    const stack: string[] = [];
    const siblings: Invocation[][] = [[]];
    let invoked = 0;
    const env: Environment = {
      accounts: state,
      heapSize,
      sysvars: this.sysvars(),
      log,
      sibling: (n) => siblings[stack.length - 1].at(-1 - n),
      invoke: (ix) => {
        const id = ix.programAddress;
        check(stack.length < 5, "CallDepth");
        check(++invoked <= 64, "MaxInstructionTraceLengthExceeded");
        check(
          !stack.includes(id) || stack.at(-1) === id,
          "ReentrancyNotAllowed",
        );
        if (precompiles.has(id)) {
          check(stack.length === 0, "UnsupportedProgramId");
          verifyPrecompile(ix, instructions);
          siblings[0].push(ix);
          return;
        }
        stack.push(id);
        siblings[stack.length] = [];
        if (stack.length > 1)
          result.innerInstructions.push({
            index,
            stackHeight: stack.length,
            instruction: ix,
          });
        env.returnData = undefined;
        log(`Program ${id} invoke [${stack.length}]`);
        const start = meter.used;
        try {
          if (id === SYSTEM_PROGRAM) {
            meter.consume(150);
            processSystem(ix, state, log);
          } else if (id === COMPUTE_BUDGET_PROGRAM) meter.consume(150);
          else {
            const program = this.program(id);
            meter.consume(8 * (Math.ceil(heapSize / 32768) - 1));
            const abi = serialize(ix, state);
            const run = () =>
              execute(program, {
                input: abi.input,
                metadata: abi.metadata,
                heapSize,
                meter,
                syscalls: syscalls(env, ix, abi, stack.length),
                trace: options.trace
                  ? (step) =>
                      options.trace!({
                        ...step,
                        programAddress: id,
                        stackHeight: stack.length,
                      })
                  : undefined,
              });
            let execution: ReturnType<typeof execute>;
            try {
              execution = run();
            } finally {
              log(
                `Program ${id} consumed ${meter.used - start} of ${meter.limit - start} compute units`,
              );
              logReturnData(env, id);
            }
            const { returnValue, input } = execution;
            if (returnValue !== 0n) throw programError(returnValue);
            abi.apply(
              Buffer.from(input.buffer, input.byteOffset, input.byteLength),
            );
          }
          const bytes = Array.from(state.values()).reduce(
            (sum, a) => sum + a.data.length,
            0,
          );
          check(
            bytes - initialSize <= 2 * MAX_DATA,
            "MaxAccountsDataAllocationsExceeded",
          );
          log(`Program ${id} success`);
          siblings[stack.length - 1].push(ix);
        } catch (e) {
          const error = asError(e);
          const message =
            error.code === "ProgramFailedToComplete" &&
            error.message.startsWith("Program aborted")
              ? "SBF program panicked"
              : error.message;
          log(`Program ${id} failed: ${message}`);
          throw e;
        } finally {
          stack.pop();
        }
      },
    };
    for (const [i, ix] of instructions.entries()) {
      index = i;
      if (introspection)
        introspection.writeUInt16LE(i, introspection.length - 2);
      try {
        env.invoke(ix);
      } catch (e) {
        result.instructionIndex = i;
        throw e;
      }
    }
    result.returnData = env.returnData;
  }
}
function programError(value: bigint) {
  const errors = [
    "",
    "Custom",
    "InvalidArgument",
    "InvalidInstructionData",
    "InvalidAccountData",
    "AccountDataTooSmall",
    "InsufficientFunds",
    "IncorrectProgramId",
    "MissingRequiredSignature",
    "AccountAlreadyInitialized",
    "UninitializedAccount",
    "NotEnoughAccountKeys",
    "AccountBorrowFailed",
    "MaxSeedLengthExceeded",
    "InvalidSeeds",
    "BorshIoError",
    "AccountNotRentExempt",
    "UnsupportedSysvar",
    "IllegalOwner",
    "MaxAccountsDataAllocationsExceeded",
    "InvalidRealloc",
    "MaxInstructionTraceLengthExceeded",
    "BuiltinProgramsMustConsumeComputeUnits",
    "InvalidAccountOwner",
    "ArithmeticOverflow",
    "Immutable",
    "IncorrectAuthority",
  ];
  if (value <= 0x100000000n) {
    const code = value & 0xffffffffn;
    return new SvmError(
      "Custom",
      `custom program error: 0x${code.toString(16)}`,
      undefined,
      code,
    );
  }
  return new SvmError(
    value & 0xffffffffn
      ? "InvalidError"
      : (errors[Number(value >> 32n)] ?? "InvalidError"),
  );
}

function logReturnData(env: Environment, id: string) {
  if (env.returnData?.data.length)
    env.log(
      `Program return: ${id} ${Buffer.from(env.returnData.data).toString("base64")}`,
    );
}
