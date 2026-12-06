import type { ICiToolchain } from './i-ci-toolchain.ts';

/** A CI toolchain, or why none can be built ("nothing to run, and why"). */
export type CiToolchainResult =
  | { readonly ok: true; readonly toolchain: ICiToolchain }
  | { readonly ok: false; readonly reason: string };
