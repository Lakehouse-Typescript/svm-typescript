import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import type { Invocation } from "./accounts.js";
import { check, SvmError } from "./errors.js";

export const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111";
export const SECP256K1_PROGRAM = "KeccakSecp256k11111111111111111111111111111";
export const SECP256R1_PROGRAM = "Secp256r1SigVerify1111111111111111111111111";
export const precompiles = new Set([
  ED25519_PROGRAM,
  SECP256K1_PROGRAM,
  SECP256R1_PROGRAM,
]);

export function recoverKey(hash: Uint8Array, sig: Uint8Array, id: number) {
  const bytes = secp256k1.recoverPublicKey(Uint8Array.of(id, ...sig), hash, {
    prehash: false,
  });
  return secp256k1.Point.fromBytes(bytes).toBytes(false).subarray(1);
}
/** Resolve instruction-relative slices before handing verification to the curve library. */
export function verifyPrecompile(ix: Invocation, all: Invocation[]) {
  const { programAddress: id, data } = ix;
  const k1 = id === SECP256K1_PROGRAM,
    r1 = id === SECP256R1_PROGRAM;
  const header = k1 ? 1 : 2,
    stride = k1 ? 11 : 14,
    count = data[0];
  check(
    data.length >= header + stride * count &&
      (count > 0 || data.length === header),
    "InvalidInstructionData",
  );
  if (r1) check(count >= 1 && count <= 8, "InvalidInstructionData");
  function slice(offset: number, index: number, size: number) {
    const src = !k1 && index === 65535 ? data : all[index]?.data;
    check(src && offset + size <= src.length, "InvalidDataOffsets");
    return src.subarray(offset, offset + size);
  }
  for (let i = 0; i < count; i++) {
    const start = header + stride * i;
    const word = (pos: number) => data.readUInt16LE(start + pos);
    const sig = slice(word(0), k1 ? data[start + 2] : word(2), k1 ? 65 : 64);
    const pub = k1
      ? slice(word(3), data[start + 5], 20)
      : slice(word(4), word(6), r1 ? 33 : 32);
    const message = k1
      ? slice(word(6), data[start + 10], word(8))
      : slice(word(8), word(12), word(10));
    try {
      const ok = k1
        ? pub.equals(
            keccak_256(
              recoverKey(keccak_256(message), sig.subarray(0, 64), sig[64]),
            ).subarray(12),
          )
        : r1
          ? p256.verify(sig, message, pub, { lowS: true })
          : ed25519.verify(sig, message, pub, { zip215: false });
      check(ok, "InvalidSignature");
    } catch {
      throw new SvmError("InvalidSignature");
    }
  }
}
