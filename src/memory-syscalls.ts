import { readBytes } from "./abi.js";
import { check } from "./errors.js";
import { HEAP_START } from "./memory.js";
import type { Syscall } from "./vm.js";

export const memoryCost = (n: bigint) => Math.max(10, Number(n / 250n));

export function memorySyscalls(heapSize: number): Record<string, Syscall> {
  let heap = HEAP_START;
  const move: Syscall = (m, t, dst, src, n) => {
    t.consume(memoryCost(n));
    if (n) m.view(dst, Number(n), true).set(readBytes(m, src, n));
    return 0n;
  };
  return {
    sol_alloc_free_: (_m, _t, size, free) => {
      if (free) return 0n;
      const ptr = (heap + 7n) & ~7n;
      if (ptr + size > HEAP_START + BigInt(heapSize)) return 0n;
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
  };
}
