// Run `npm run demo` from the repository root.

import { SVM, address, transfer } from "svm-typescript";
const svm = new SVM();
const payer = address(new Uint8Array(32).fill(1));
const recipient = address(new Uint8Array(32).fill(2));
svm.airdrop(payer, 10_000_000n);
const tx = {
  feePayer: payer,
  signers: [payer],
  instructions: [transfer(payer, recipient, 1_000_000n)],
};
const preview = svm.simulateTransaction(tx);
if (!preview.ok) throw preview.error;
console.log("Predicted fee", preview.fee);
const result = svm.sendTransaction(tx);
if (!result.ok) throw result.error;
console.log("Recipient balance", svm.getBalance(recipient));
