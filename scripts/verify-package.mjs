import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const tmp = mkdtempSync(join(tmpdir(), "svm-consumer-"));
const tsc = resolve("node_modules/.bin/tsc");
const run = (cmd, args, cwd = tmp) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
try {
  const [pack] = JSON.parse(
    run("npm", ["pack", "--json", "--pack-destination", tmp], process.cwd()),
  );
  writeFileSync(
    join(tmp, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  run("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "./" + pack.filename,
  ]);
  writeFileSync(
    join(tmp, "consumer.mts"),
    `
    import {SVM,MEMO_PROGRAM,assemble,execute,type TransactionResult} from 'svm-typescript'
    const s=new SVM()
    const result:TransactionResult=s.simulateTransaction({instructions:[{programAddress:MEMO_PROGRAM,data:new TextEncoder().encode('packed')}]})
    if(!result.ok)throw new Error(result.error.code)
    if(!result.logs.includes('Program log: packed'))throw Error('memo')
    if(execute(assemble('mov r0, 42\\nexit')).returnValue!==42n)throw Error('vm')
  `,
  );
  run(tsc, [
    "--strict",
    "--module",
    "NodeNext",
    "--target",
    "ES2023",
    "consumer.mts",
  ]);
  run(process.execPath, ["consumer.mjs"]);
  run(process.execPath, [
    "-e",
    "if (!require('svm-typescript').SVM) process.exit(1)",
  ]);
  for (const name of ["svm-typescript", "svm-ts"]) {
    const result = run("./node_modules/.bin/" + name, [
      "simulate",
      "node_modules/svm-typescript/examples/transfer.json",
    ]);
    assert.equal(JSON.parse(result).fee, "5000");
  }
  console.log(
    pack.filename,
    pack.size,
    "bytes. ESM, require, declarations, bundled programs and both binaries passed.",
  );
} catch (e) {
  if (e.stdout) console.error(e.stdout);
  throw e;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
