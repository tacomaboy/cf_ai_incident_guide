/** Converts a raw Slack timestamp, or the ISO time on an older inbox row, to microseconds. */
export function slackMicroseconds(timestamp: string): bigint | undefined {
  const raw = /^(\d+)\.(\d{6})$/.exec(timestamp);
  if (raw) return BigInt(raw[1]!) * 1_000_000n + BigInt(raw[2]!);
  const milliseconds = Date.parse(timestamp);
  return Number.isFinite(milliseconds) ? BigInt(milliseconds) * 1_000n : undefined;
}

/** Simulated Slack posts use the Worker's clock, which has millisecond precision. */
export function simulatedSlackTs(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1_000);
  const fraction = (milliseconds - seconds * 1_000) * 1_000;
  return `${seconds}.${String(fraction).padStart(6, "0")}`;
}
