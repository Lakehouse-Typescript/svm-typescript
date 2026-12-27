import { assembleProgram, execute } from "../dist/index.js";
import fs from "node:fs";
const source = fs.readFileSync(process.argv[2] + "/tests/execution.rs", "utf8");
let count = 0,
  failed = 0;
for (const [, text, limit, value] of source.matchAll(
  /test_interpreter_and_jit_asm!\(\s*"([^"]+)",\s*NO_INPUT,\s*TestContextObject::new\((\d+)\),\s*ProgramResult::Ok\((0x[\da-fA-F_]+|[\d_]+)\)/g,
)) {
  try {
    const bytes = assembleProgram(text, 4);
    const result = execute(bytes, { computeLimit: Number(limit) });
    if (result.returnValue !== BigInt(value.replaceAll("_", "")))
      throw new Error("expected " + value + " got " + result.returnValue);
    count++;
  } catch (e) {
    failed++;
    console.log(e.message, text.trim().slice(0, 140));
  }
}
console.log({ count, failed });
if (failed || !count) process.exitCode = 1;
