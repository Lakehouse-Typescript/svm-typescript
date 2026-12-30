import { SvmError } from "./errors.js";
import type { Environment } from "./syscalls.js";

export function programError(value: bigint) {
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

export function logReturnData(env: Environment, id: string) {
  if (env.returnData?.data.length)
    env.log(
      `Program return: ${id} ${Buffer.from(env.returnData.data).toString("base64")}`,
    );
}
