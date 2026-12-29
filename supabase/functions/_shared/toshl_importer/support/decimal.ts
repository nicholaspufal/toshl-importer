// Exact decimal arithmetic for statement amounts. Number("") is 0 and floats
// drift, so every amount is parsed here before it becomes a JSON number.
export class Decimal {
  readonly units: bigint;
  readonly scale: number;

  private constructor(units: bigint, scale: number) {
    this.units = units;
    this.scale = scale;
  }

  static parse(value: unknown): Decimal | null {
    const match = String(value ?? "")
      .trim()
      .match(/^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d{1,3}))?$/);
    if (!match) return null;

    const [whole, fraction = ""] = match[2].split(".");
    let units = BigInt(`${whole}${fraction}` || "0");
    let scale = fraction.length - Number(match[3] ?? 0);

    if (scale < 0) {
      units *= 10n ** BigInt(-scale);
      scale = 0;
    }

    return new Decimal(match[1] === "-" ? -units : units, scale);
  }

  negate(): Decimal {
    return new Decimal(-this.units, this.scale);
  }

  add(other: Decimal): Decimal {
    const scale = Math.max(this.scale, other.scale);
    return new Decimal(this.unitsAt(scale) + other.unitsAt(scale), scale);
  }

  compare(other: Decimal): number {
    const scale = Math.max(this.scale, other.scale);
    const difference = this.unitsAt(scale) - other.unitsAt(scale);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  // Division rounded half away from zero, like BigDecimal#round.
  divideRounded(divisor: Decimal, places: number): Decimal {
    const numerator = this.units * 10n ** BigInt(divisor.scale + places);
    const denominator = divisor.units * 10n ** BigInt(this.scale);
    const negative = numerator < 0n !== denominator < 0n;
    const top = numerator < 0n ? -numerator : numerator;
    const bottom = denominator < 0n ? -denominator : denominator;
    const rounded = (top * 2n + bottom) / (bottom * 2n);

    return new Decimal(negative ? -rounded : rounded, places);
  }

  get isZero(): boolean {
    return this.units === 0n;
  }

  get isNegative(): boolean {
    return this.units < 0n;
  }

  // Canonical text: -25, -25.0 and -25.00 all give "-25", so equal amounts
  // always produce equal duplicate-detection keys.
  toString(): string {
    const negative = this.units < 0n;
    const digits = String(negative ? -this.units : this.units).padStart(this.scale + 1, "0");
    const whole = digits.slice(0, digits.length - this.scale);
    const fraction = digits.slice(digits.length - this.scale).replace(/0+$/, "");
    return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
  }

  toNumber(): number {
    const value = Number(this.toString());
    return value === 0 ? 0 : value;
  }

  private unitsAt(scale: number): bigint {
    return this.units * 10n ** BigInt(scale - this.scale);
  }
}

export function amountKey(value: unknown): string {
  return Decimal.parse(value)?.toString() ?? String(value);
}

export function roundMoney(value: number): number {
  const rounded = Decimal.parse(value)?.divideRounded(Decimal.parse(1)!, 2).toNumber();
  return rounded ?? 0;
}
