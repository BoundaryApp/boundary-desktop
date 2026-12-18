import type { TestPackage } from './testPackage';

/** A package the host ships, with the hash of its exact text. */
export interface BundledPackage {
  pkg: TestPackage;
  hash: string;
  text: string;
}

export function findPackage(packages: readonly BundledPackage[], id: string, hash: string): BundledPackage | null {
  return packages.find((p) => p.pkg.id === id && p.hash === hash) ?? null;
}
