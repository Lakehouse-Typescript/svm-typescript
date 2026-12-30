#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import {
  assemble,
  SVM,
  loadRaw,
  loadElf,
  execute,
  disassemble,
  SvmError,
  type SbpfVersion,
  type TraceStep,
} from "./index.js";
import { check } from "./errors.js";

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === "svm-typescript" ? invokedName : "svm-ts";

const help = `Usage: ${cliName} <command> [options]

  ${cliName} assemble SOURCE.s [--version 0..4] > program.bin
  ${cliName} inspect PROGRAM.so
  ${cliName} disassemble PROGRAM.so
  ${cliName} run PROGRAM.so [--input HEX] [--limit UNITS] [--trace]
  ${cliName} simulate FIXTURE.json [--trace]

  -h, --help  Show this help
  --version   Print the installed version when used alone

Use --raw with --version 0..4 for a raw instruction file.
Use - to read a program or fixture from stdin.
Run accepts serialized program memory. Simulate builds account memory for you.
Trace events go to stderr. Results go to stdout.

Example:
  ${cliName} assemble sum.s | ${cliName} run - --raw`;

function json(value: unknown) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Map) return Object.fromEntries(v);
    if (v instanceof Error) return { ...v, message: v.message };
    if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
    if (v?.type === "Buffer" && Array.isArray(v.data))
      return Buffer.from(v.data).toString("hex");
    return v;
  });
}
function hex(value = "") {
  check(/^(?:[0-9a-f]{2})*$/i.test(value), "InvalidHex");
  return Buffer.from(value, "hex");
}
function trace(step: TraceStep) {
  console.error(json(step));
}

function main() {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    const pkg = new URL("../package.json", import.meta.url);
    console.log(JSON.parse(readFileSync(pkg, "utf8")).version);
    return;
  }
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      raw: { type: "boolean" },
      trace: { type: "boolean" },
      input: { type: "string" },
      limit: { type: "string" },
      version: { type: "string" },
    },
  });
  if (values.help || !positionals.length) {
    console.log(help);
    return;
  }
  const [command, file] = positionals;
  check(
    positionals.length === 2 &&
      ["assemble", "inspect", "disassemble", "run", "simulate"].includes(
        command,
      ),
    "Usage",
    help,
  );
  const bytes = readFileSync(file === "-" ? 0 : file);
  const tracing = values.trace ? trace : undefined;
  if (command === "assemble") {
    check(
      !values.raw &&
        !values.trace &&
        values.input === undefined &&
        values.limit === undefined,
      "Usage",
      help,
    );
    process.stdout.write(
      assemble(bytes.toString(), Number(values.version ?? 0) as SbpfVersion),
    );
    return;
  }
  if (command === "simulate") {
    check(
      !values.raw &&
        values.input === undefined &&
        values.limit === undefined &&
        values.version === undefined,
      "Usage",
      help,
    );
    const fixture = JSON.parse(bytes.toString());
    const bank = new SVM();
    for (const [id, path] of Object.entries<string>(fixture.programs ?? {}))
      bank.addProgram(id, readFileSync(resolve(dirname(file), path)));
    for (const [id, a] of Object.entries<{
      lamports: string;
      owner?: string;
      data?: string;
    }>(fixture.accounts ?? {})) {
      bank.setAccount(id, {
        lamports: BigInt(a.lamports),
        owner: a.owner,
        data: hex(a.data),
      });
    }
    const tx = fixture.transaction;
    const result = bank.simulateTransaction(
      typeof tx === "string"
        ? hex(tx)
        : {
            ...tx,
            instructions: tx.instructions.map((ix: { data?: string }) => ({
              ...ix,
              data: hex(ix.data),
            })),
          },
      { trace: tracing },
    );
    console.log(json(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  check(values.raw || values.version === undefined, "Usage", help);
  check(
    command === "run" ||
      (!values.trace &&
        values.input === undefined &&
        values.limit === undefined),
    "Usage",
    help,
  );
  const p = values.raw
    ? loadRaw(bytes, Number(values.version ?? 0) as SbpfVersion)
    : loadElf(bytes);
  if (command === "inspect") {
    const syscalls = [
      ...new Set(
        Array.from(p.calls.values()).filter((v) => typeof v === "string"),
      ),
    ];
    console.log(
      json({
        version: p.version,
        entrypoint: p.entrypoint,
        textAddress: p.textAddress,
        slots: p.instructions.length,
        syscalls,
      }),
    );
  } else if (command === "disassemble") {
    const lines = disassemble(p.text, p.version);
    for (const line of lines) {
      const target = p.calls.get(parseInt(line, 10));
      console.log(target === undefined ? line : line + "  // " + target);
    }
  } else {
    const result = execute(p, {
      input: hex(values.input),
      computeLimit: Number(values.limit ?? 200000),
      trace: tracing,
    });
    console.log(json(result));
  }
}
try {
  main();
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  const invalidFlag =
    e instanceof TypeError &&
    "code" in e &&
    String(e.code).startsWith("ERR_PARSE_ARGS_");
  console.error(
    json({
      error: e instanceof SvmError ? e.code : "Error",
      message: invalidFlag
        ? `${message.split(". To specify a positional argument")[0]}. Run ${cliName} --help for usage.`
        : message,
    }),
  );
  process.exitCode = 1;
}
