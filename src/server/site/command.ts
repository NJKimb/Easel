// `easel site` and `easel reset-password`: running Easel as a website.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { UsageError, type ResetPasswordCommand, type SiteCommand } from "../options.js";
import { log, ROOT } from "../root.js";
import { AccountError, Accounts } from "./accounts.js";
import { accountsFile, startSite } from "./site.js";
import { parseSecret, Vault } from "./vault.js";

/** The secret comes from the environment only: a command line can be read by anybody on the machine. */
function secret(): Buffer {
  const given = process.env.EASEL_SECRET_KEY;
  const parsed = given ? parseSecret(given) : null;
  if (!parsed) throw new UsageError(`${given ? "EASEL_SECRET_KEY must be" : "set EASEL_SECRET_KEY to"} 32 random bytes, in hex or base64; make one with: openssl rand -hex 32`);
  return parsed;
}

export async function runSiteCommand(cmd: SiteCommand): Promise<number> {
  const signupCode = process.env.EASEL_SIGNUP_CODE?.trim() || null;
  if (!signupCode && !cmd.openSignup) throw new UsageError("set EASEL_SIGNUP_CODE to an invite code that new users must enter, or let anybody sign up with --open-signup");
  if (signupCode && cmd.openSignup) throw new UsageError("--open-signup lets anybody in, so it can't go together with EASEL_SIGNUP_CODE");
  const viewerDir = join(ROOT, "dist", "viewer");
  if (!existsSync(join(viewerDir, "index.html"))) log("The viewer is not built yet. Run: npm run build:viewer");
  const site = await startSite({ ...cmd, viewerDir, secret: secret(), signupCode }).catch(explain);
  log(`listening on ${site.url}, for ${cmd.publicUrl.origin}`);
  log(signupCode ? "new users need the invite code" : "anybody can sign up");
  // one user's trouble must not take the others down with it
  process.on("unhandledRejection", (err) => console.error("[easel] unhandled:", err));
  await new Promise<void>((stop) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => stop());
  });
  await site.close();
  process.exit(0);
}

export async function runResetPasswordCommand(cmd: ResetPasswordCommand): Promise<number> {
  const file = accountsFile(cmd.dataDir);
  if (!existsSync(file)) throw new UsageError(`there are no accounts in ${cmd.dataDir}`);
  let accounts: Accounts;
  try {
    accounts = new Accounts(file, new Vault(secret()));
  } catch (err) {
    return explain(err);
  }
  try {
    const user = accounts.find(cmd.email);
    if (!user) throw new UsageError(`nobody has an account with the email ${cmd.email}`);
    const password = randomBytes(12).toString("base64url");
    await accounts.setPassword(user.id, password);
    process.stdout.write(`New password for ${user.email}: ${password}\nThey are signed out everywhere, and can change it under Account.\n`);
    return 0;
  } finally {
    accounts.close();
  }
}

function explain(err: unknown): never {
  throw err instanceof AccountError ? new UsageError(err.message) : err;
}
