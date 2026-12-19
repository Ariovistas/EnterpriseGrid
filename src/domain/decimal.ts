// Fixed-scale decimals as BigInt "units". 0.1 + 0.2 really is 0.3 here.
// Browser-safe: no Node imports.

export interface Dec {
  units: bigint; // value * 10^scale
  scale: number;
}

const DEC_RE = /^([+-])?(\d{1,18})(?:\.(\d{1,18}))?$/;

/** Parse a decimal string (or a finite number) at a fixed scale. Returns null when it is not a decimal
 * or has more fractional digits than the scale allows. */
export function parseDec(input: unknown, scale: number): Dec | null {
  let text: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    text = String(input);
    if (/e/i.test(text)) return null;
  } else if (typeof input === 'string') {
    text = input.trim();
  } else {
    return null;
  }
  const m = DEC_RE.exec(text);
  if (!m) return null;
  const frac = m[3] ?? '';
  if (frac.length > scale) {
    // allow trailing zeros beyond scale ("1.500" at scale 2)
    if (!/^0*$/.test(frac.slice(scale))) return null;
  }
  const fracPadded = (frac + '0'.repeat(scale)).slice(0, scale);
  let units = BigInt(m[2] + fracPadded);
  if (m[1] === '-') units = -units;
  return { units, scale };
}

export function rescale(d: Dec, scale: number): Dec {
  if (scale === d.scale) return d;
  if (scale > d.scale) return { units: d.units * 10n ** BigInt(scale - d.scale), scale };
  const div = 10n ** BigInt(d.scale - scale);
  return { units: roundDiv(d.units, div), scale };
}

export function cmpDec(a: Dec, b: Dec): number {
  const s = Math.max(a.scale, b.scale);
  const x = rescale(a, s).units;
  const y = rescale(b, s).units;
  return x < y ? -1 : x > y ? 1 : 0;
}

export function addDec(a: Dec, b: Dec): Dec {
  const s = Math.max(a.scale, b.scale);
  return { units: rescale(a, s).units + rescale(b, s).units, scale: s };
}

/** Round half away from zero. */
export function roundDiv(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new Error('division by zero');
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  let q = an / ad;
  if ((an % ad) * 2n >= ad) q += 1n;
  return neg ? -q : q;
}

export function formatDec(d: Dec): string {
  const neg = d.units < 0n;
  const abs = (neg ? -d.units : d.units).toString().padStart(d.scale + 1, '0');
  const int = d.scale ? abs.slice(0, abs.length - d.scale) : abs;
  const frac = d.scale ? '.' + abs.slice(abs.length - d.scale) : '';
  return (neg ? '-' : '') + int + frac;
}
