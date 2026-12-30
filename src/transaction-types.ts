import type {
  Account,
  ReadonlyBytes,
  LocalTransaction,
  Invocation,
  Clock,
} from "./accounts.js";
import { SvmError } from "./errors.js";
import type { ReturnData } from "./syscalls.js";
import type { TraceStep } from "./vm.js";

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
export interface Receipt {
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
