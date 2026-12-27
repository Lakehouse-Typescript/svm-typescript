import { readFileSync } from "node:fs";
import { address } from "../dist/index.js";
export const key = (n) => address(Buffer.alloc(32, n));
export const fixture = (name) =>
  readFileSync(new URL("./fixtures/" + name + ".so", import.meta.url));
export function ins(op, dst = 0, src = 0, k = 0, offset = 0) {
  const b = Buffer.alloc(8);
  b[0] = op;
  b[1] = src * 16 + dst;
  b.writeInt16LE(offset, 2);
  b.writeUInt32LE(k >>> 0, 4);
  return b;
}
export const code = (...words) => Buffer.concat(words.map((w) => ins(...w)));
export const exit = [0x95];
export const mov = (d, n) => [0xb7, d, 0, n];
