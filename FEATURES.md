# SVM features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Preview a transaction

- [Simulate a transfer](examples/transfer.mjs) and inspect the fee, execution units and resulting balances while the bank keeps its original state.
- Send the transaction to commit the transfer. Use [signed legacy or v0 messages](GUIDE.md#transaction-inputs) for application inputs and trusted signer lists for local fixtures.

## Run a compiled program

- [Load an ELF program](GUIDE.md#load-a-compiled-program), create its accounts and inspect the account data after execution.
- Use `fork()` to compare transactions from a shared starting point. Set the clock or advance the slot to test time-dependent behavior.

## Trace sBPF instructions

- Assemble the [sum example](examples/sum.s) to add the integers from 1 through 10 and return 55 in register zero.
- [Trace the loop](GUIDE.md#inspect-sbpf-execution) with a callback that records the program counter, instruction name and register values.
