// Who may use a hosted Easel: users, their sign-ins, and the API keys they linked, in one
// SQLite file. Passwords are stored as scrypt hashes, sign-ins as hashes of their tokens, and
// API keys sealed by the vault. Nothing here can be turned back into a password or a cookie.

import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { chmodSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Linkable } from "../providers/index.js";
import type { Vault } from "./vault.js";

export interface User {
  id: string;
  email: string;
}

export interface Link {
  provider: Linkable;
  /** the last characters of the key, to tell one from another */
  ending: string;
  linkedAt: string;
}

/** Something the person can put right. The message is for them. */
export class AccountError extends Error {}

export const SESSION_DAYS = 30;
export const EMAIL_LENGTH = 254;
export const PASSWORD_LENGTH = { min: 10, max: 200 } as const;
const DAY_MS = 86_400_000;
/** So that a token found in a file or a log says what it is. */
const TOOL_TOKEN = "easel_";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS tool_tokens (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS links (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    sealed BLOB NOT NULL,
    ending TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    PRIMARY KEY (user_id, provider)
  ) STRICT;
`;

export class Accounts {
  private readonly db: DatabaseSync;

  /** Opens the database, or makes it. Throws if its keys were sealed with another secret. */
  constructor(
    file: string,
    private readonly vault: Vault,
  ) {
    if (file !== ":memory:") {
      closeSync(openSync(file, "a", 0o600)); // SQLite would make it readable for everybody
      chmodSync(file, 0o600);
    }
    this.db = new DatabaseSync(file);
    // the timeout first: the others may already have to wait for another process
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
    this.db.exec(SCHEMA);
    const mark = vault.fingerprint();
    this.db.prepare("INSERT OR IGNORE INTO settings (name, value) VALUES ('vault', ?)").run(mark);
    const known = this.db.prepare("SELECT value FROM settings WHERE name = 'vault'").get() as { value: string };
    if (known.value !== mark) {
      this.db.close();
      throw new AccountError("EASEL_SECRET_KEY is not the one this data folder was made with, so the linked API keys can't be opened");
    }
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------- users

  async signUp(email: string, password: string): Promise<User> {
    const address = checkEmail(email);
    checkPassword(password);
    const taken = () => new AccountError("There is already an account with that email. Sign in instead.");
    if (this.byEmail(address)) throw taken();
    const user = { id: randomBytes(12).toString("hex"), email: address };
    const hash = await hashPassword(password);
    // somebody may have taken the address while the password was being hashed
    const { changes } = this.db
      .prepare("INSERT OR IGNORE INTO users (id, email, password, created_at) VALUES (?, ?, ?, ?)")
      .run(user.id, user.email, hash, new Date().toISOString());
    if (!changes) throw taken();
    return user;
  }

  /** The user, if the password is right. Takes as long when there is no such user. */
  async check(email: string, password: string): Promise<User | null> {
    const row = this.byEmail(normalEmail(email));
    const right = await verifyPassword(password.slice(0, PASSWORD_LENGTH.max + 1), row?.password ?? (await nobody()));
    return row && right ? { id: row.id, email: row.email } : null;
  }

  /** Set a new password, sign the user out everywhere, and disconnect their tools. */
  async setPassword(userId: string, password: string): Promise<void> {
    checkPassword(password);
    const hash = await hashPassword(password);
    this.db.exec("BEGIN IMMEDIATE"); // a new password must not leave an old sign-in behind
    try {
      this.db.prepare("UPDATE users SET password = ? WHERE id = ?").run(hash, userId);
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
      this.dropToolToken(userId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Forget the user, with their sign-ins and linked keys. Their drawings are files, and somebody else's job. */
  remove(userId: string): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  }

  find(email: string): User | null {
    const row = this.byEmail(normalEmail(email));
    return row ? { id: row.id, email: row.email } : null;
  }

  private byEmail(email: string): { id: string; email: string; password: string } | undefined {
    return this.db.prepare("SELECT id, email, password FROM users WHERE email = ?").get(email) as { id: string; email: string; password: string } | undefined;
  }

  // -------------------------------------------------------------- sign-ins

  /** Sign a user in: returns the token for their cookie. */
  openSession(userId: string, now = Date.now()): string {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash(token), userId, now + SESSION_DAYS * DAY_MS);
    return token;
  }

  whoIs(token: string, now = Date.now()): User | null {
    const row = this.db
      .prepare("SELECT users.id, users.email FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires_at > ?")
      .get(tokenHash(token), now) as { id: string; email: string } | undefined;
    return row ? { id: row.id, email: row.email } : null;
  }

  closeSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(token));
  }

  // -------------------------------------------------------------- the user's own tools

  /** A new token for the user's tools to connect with. The one before it stops working. */
  newToolToken(userId: string): string {
    const token = TOOL_TOKEN + randomBytes(32).toString("base64url");
    this.db.prepare("INSERT OR REPLACE INTO tool_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)").run(userId, tokenHash(token), new Date().toISOString());
    return token;
  }

  dropToolToken(userId: string): void {
    this.db.prepare("DELETE FROM tool_tokens WHERE user_id = ?").run(userId);
  }

  /** When the user's token was made, or null if there is none. */
  toolTokenSince(userId: string): string | null {
    const row = this.db.prepare("SELECT created_at FROM tool_tokens WHERE user_id = ?").get(userId) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }

  whoseTool(token: string): User | null {
    const row = this.db.prepare("SELECT users.id, users.email FROM tool_tokens JOIN users ON users.id = tool_tokens.user_id WHERE token_hash = ?").get(tokenHash(token)) as User | undefined;
    return row ? { id: row.id, email: row.email } : null;
  }

  // -------------------------------------------------------------- linked keys

  links(userId: string): Link[] {
    const rows = this.db.prepare("SELECT provider, ending, linked_at FROM links WHERE user_id = ?").all(userId) as { provider: Linkable; ending: string; linked_at: string }[];
    return rows.map((r) => ({ provider: r.provider, ending: r.ending, linkedAt: r.linked_at }));
  }

  link(userId: string, provider: Linkable, key: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO links (user_id, provider, sealed, ending, linked_at) VALUES (?, ?, ?, ?, ?)")
      .run(userId, provider, this.vault.seal(key, place(userId, provider)), key.slice(-4), new Date().toISOString());
  }

  unlink(userId: string, provider: Linkable): void {
    this.db.prepare("DELETE FROM links WHERE user_id = ? AND provider = ?").run(userId, provider);
  }

  /** A user's API key in the clear, to call the provider with. */
  key(userId: string, provider: Linkable): string | null {
    const row = this.db.prepare("SELECT sealed FROM links WHERE user_id = ? AND provider = ?").get(userId, provider) as { sealed: Uint8Array } | undefined;
    return row ? this.vault.open(row.sealed, place(userId, provider)) : null;
  }
}

const place = (userId: string, provider: Linkable) => `${userId}:${provider}`;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const normalEmail = (email: string) => email.trim().toLowerCase();

function checkEmail(email: string): string {
  const address = normalEmail(email);
  if (address.length > EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new AccountError("Enter a valid email address.");
  return address;
}

function checkPassword(password: string): void {
  const { min, max } = PASSWORD_LENGTH;
  if (password.length < min) throw new AccountError(`Use a password of at least ${min} characters.`);
  if (password.length > max) throw new AccountError(`Use a password of at most ${max} characters.`);
}

// ---------------------------------------------------------------- passwords

/** About 64 MB and a tenth of a second for each guess. */
const COST = { N: 65536, r: 8, p: 1 } as const;
const HASH_BYTES = 32;

const derive = (password: string, salt: Buffer, { N, r, p }: Required<Pick<ScryptOptions, "N" | "r" | "p">>): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, HASH_BYTES, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key)));
  });

/** The cost is written down with the hash, so it can be raised later without locking anybody out. */
async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64"), key.toString("base64")].join("$");
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, N, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt") return false;
  const key = await derive(password, Buffer.from(salt, "base64"), { N: Number(N), r: Number(r), p: Number(p) });
  return timingSafeEqual(key, Buffer.from(hash, "base64"));
}

let nobodysHash: Promise<string> | null = null;
/** A hash no password fits, for checking the password of a user who isn't there. */
const nobody = () => (nobodysHash ??= hashPassword(randomBytes(32).toString("hex")));
