import { check, SvmError } from "./errors.js";
import type { Executable } from "./elf.js";
export const STACK_START = 2n << 32n,
  HEAP_START = 3n << 32n,
  INPUT_START = 4n << 32n;
export class Meter {
  used = 0;
  constructor(readonly limit: number) {
    check(Number.isSafeInteger(limit) && limit >= 0, "InvalidComputeLimit");
  }
  consume(units = 1) {
    check(Number.isSafeInteger(units) && units >= 0, "InvalidCost");
    if (units > this.limit - this.used) {
      this.used = this.limit;
      throw new SvmError("ComputationalBudgetExceeded");
    }
    this.used += units;
  }
}
export class Memory {
  private regions: (Buffer | undefined)[];
  constructor(program: Executable, input: Uint8Array, heapSize: number) {
    check(
      Number.isInteger(heapSize) && heapSize >= 0 && heapSize <= 262144,
      "InvalidHeapSize",
    );
    this.regions = [
      program.version >= 3 ? Buffer.from(program.rodata) : undefined,
      program.version >= 3 ? undefined : Buffer.from(program.rodata),
      Buffer.alloc(4096 * 64),
      Buffer.alloc(heapSize),
      Buffer.from(input.buffer, input.byteOffset, input.length),
    ];
  }
  /** A view into one region. The program can only write stack, heap and input. */
  view(address: bigint, length: number, write = false): Buffer {
    const region = Number(address >> 32n),
      offset = Number(address & 0xffffffffn);
    const bytes = this.regions[region];
    if (
      !bytes ||
      (write && region < 2) ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      offset + length > bytes.length
    )
      throw new SvmError(
        "AccessViolation",
        `Invalid ${write ? "write" : "read"} of ${length} bytes at 0x${address.toString(16)}`,
      );
    return bytes.subarray(offset, offset + length);
  }
  load(address: bigint, size = 8) {
    const bytes = this.view(address, size);
    return size === 8
      ? bytes.readBigUInt64LE()
      : BigInt(bytes.readUIntLE(0, size));
  }
  store(address: bigint, value: bigint, size = 8) {
    const bytes = this.view(address, size, true);
    const v = BigInt.asUintN(size * 8, value);
    if (size === 8) bytes.writeBigUInt64LE(v);
    else bytes.writeUIntLE(Number(v), 0, size);
  }
}
