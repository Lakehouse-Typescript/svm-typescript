import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { code, exit, mov } from "./helpers.mjs";
function cli(args, input) {
  return spawnSync(process.execPath, ["dist/cli.js", ...args], {
    input,
    encoding: "utf8",
  });
}
test("CLI shows help and inspects, disassembles and executes ELF", () => {
  assert.match(cli(["--help"]).stdout, /simulate/);
  const path = "test/fixtures/relative_call.so";
  assert.equal(JSON.parse(cli(["inspect", path]).stdout).version, 3);
  assert.match(cli(["disassemble", path]).stdout, /call/);
  const result = cli(["run", path, "--input", "01", "--trace"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).returnValue, "3");
  assert.equal(result.stderr.trim().split("\n").length, 16);
});
test("CLI bytecode stdin and input diagnostics", () => {
  const program = code(mov(0, 3), exit);
  assert.equal(
    JSON.parse(cli(["run", "-", "--raw"], program).stdout).returnValue,
    "3",
  );
  for (const flags of [
    ["--input", "f"],
    ["--limit", "1"],
    ["--version", "8"],
  ]) {
    const result = cli(["run", "-", "--raw", ...flags], program);
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stderr).error);
  }
});
test("CLI transaction fixture returns machine-readable balances and errors", () => {
  const result = cli(["simulate", "examples/transfer.json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).fee, "5000");
  const err = cli(["simulate", "-"], JSON.stringify({ transaction: "00" }));
  assert.equal(err.status, 1);
  assert.equal(JSON.parse(err.stdout).error.code, "InvalidTransaction");
});

test("CLI assembly is binary and runs as raw stdin", () => {
  const compiled = spawnSync(process.execPath, [
    "dist/cli.js",
    "assemble",
    "examples/sum.s",
  ]);
  assert.equal(compiled.status, 0);
  const result = cli(["run", "-", "--raw"], compiled.stdout);
  assert.equal(JSON.parse(result.stdout).returnValue, "55");
});
