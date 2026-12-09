/** Compare Windows path spellings without folding potentially case-sensitive directory and file names. */
export function windowsPathForComparison(path: string): string {
  return path.replaceAll('\\', '/').replace(/^[a-z]:(?=\/)/, (drive) => drive.toUpperCase())
}
