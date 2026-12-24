// Encrypts the API keys that users link. The secret that opens them (EASEL_SECRET_KEY) is only
// ever in the server's environment, so a copy of the database or its backup gives no keys away.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The secret as 32 bytes, from 64 hex digits or base64. Null if it is neither. */
export function parseSecret(given: string): Buffer | null {
  const s = given.trim();
  const bytes = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, "hex") : /^[A-Za-z0-9+/_-]{43}=?$/.test(s) ? Buffer.from(s, "base64") : null;
  return bytes?.length === 32 ? bytes : null;
}

export class Vault {
  constructor(private readonly secret: Buffer) {
    if (secret.length !== 32) throw new Error("the vault's secret must be 32 bytes");
  }

  /** Encrypt a text for one place (such as "user 7's Claude key"). It only opens again for that place. */
  seal(text: string, place: string): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.secret, iv);
    cipher.setAAD(Buffer.from(place));
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
  }

  /** Throws if it was sealed with another secret or for another place, or has been changed. */
  open(sealed: Uint8Array, place: string): string {
    const b = Buffer.from(sealed);
    if (b[0] !== VERSION) throw new Error("unknown kind of sealed text");
    const body = 1 + IV_BYTES + TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", this.secret, b.subarray(1, 1 + IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(place));
    decipher.setAuthTag(b.subarray(1 + IV_BYTES, body));
    return Buffer.concat([decipher.update(b.subarray(body)), decipher.final()]).toString("utf8");
  }

  /** Tells one secret from another without giving it away. */
  fingerprint(): string {
    return createHmac("sha256", this.secret).update("easel vault").digest("hex");
  }
}
