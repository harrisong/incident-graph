/** java.util.Random-compatible workload generation makes seed 7 match the Java counterexamples. */
export class JavaRandom {
  private value: bigint;
  constructor(seed: number) { this.value = (BigInt(seed) ^ 0x5deece66dn) & ((1n << 48n) - 1n); }
  private next(bits: number): number {
    this.value = (this.value * 0x5deece66dn + 11n) & ((1n << 48n) - 1n);
    return Number(this.value >> BigInt(48 - bits));
  }
  int(bound: number): number {
    if ((bound & -bound) === bound) return Number((BigInt(bound) * BigInt(this.next(31))) >> 31n);
    for (;;) {
      const bits = this.next(31), value = bits % bound;
      if (bits - value + bound - 1 < 2 ** 31) return value;
    }
  }
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export async function sha256(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
}

export function crc32(text: string): string {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

export function validateSeed(seed: number): void {
  if (!Number.isSafeInteger(seed) || seed < -2147483648 || seed > 2147483647) throw new Error('Use a signed 32-bit integer seed.');
}

export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
