/** Compute HMAC-SHA256 of message using secret, return lowercase hex. */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(message);

  const key = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign("HMAC", key, messageData);
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let acc = 0;
  for (let i = 0; i < a.length; i++) {
    acc |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return acc === 0;
}

/** Slack request signing: v0=HMAC-SHA256(secret, `v0:${timestamp}:${body}`) as lowercase hex. */
export async function verifySlackSignature(input: {
  body: string;
  timestamp: string | null;
  signature: string | null;
  secret: string;
  now?: number;
}): Promise<boolean> {
  const { body, timestamp, signature, secret, now = Date.now() } = input;

  if (timestamp === null || signature === null) return false;
  if (!/^-?\d+$/.test(timestamp)) return false;

  const tsSeconds = Number(timestamp);
  const diffSeconds = Math.abs(now / 1000 - tsSeconds);
  if (diffSeconds > 300) return false;

  const message = `v0:${timestamp}:${body}`;
  const expected = `v0=${await hmacSha256Hex(secret, message)}`;

  return timingSafeEqual(signature, expected);
}

/** Jira Cloud webhook secret: header X-Hub-Signature is "sha256=" + lowercase hex HMAC-SHA256(secret, raw body). */
export async function verifyJiraSignature(input: {
  body: string;
  signature: string | null;
  secret: string;
}): Promise<boolean> {
  const { body, signature, secret } = input;

  if (signature === null) return false;

  const eqIndex = signature.indexOf("=");
  if (eqIndex === -1) return false;

  const method = signature.slice(0, eqIndex);
  const hex = signature.slice(eqIndex + 1);

  if (method !== "sha256") return false;

  const expectedHex = await hmacSha256Hex(secret, body);
  return timingSafeEqual(hex, expectedHex);
}
