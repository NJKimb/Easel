// The services a user can link, and checking a key with its service before it is kept.

import type { KeySource, Linkable } from "../providers/index.js";
import { AccountError, type Accounts } from "./accounts.js";

interface Service {
  /** what the account page calls it */
  label: string;
  /** where a user makes a key */
  keysPage: string;
  /** what is wrong with the look of a key, if anything */
  problem(key: string): string | null;
  /** a request that costs nothing and needs a good key */
  probe(key: string): { url: string; headers: Record<string, string> };
  /** whether the answer to it means that the key is no good */
  refused(status: number): boolean;
  /** an answer other than a success that a good key can get */
  alsoGood?: number;
}

export const SERVICES: Record<Linkable, Service> = {
  claude: {
    label: "Anthropic (Claude)",
    keysPage: "https://platform.claude.com/docs/en/get-api-key",
    problem: (key) =>
      key.startsWith("sk-ant-api")
        ? null
        : key.startsWith("sk-ant-")
          ? "That is not an API key. Anthropic doesn't let other sites use a Claude plan's sign-in, so make an API key in the Claude Console."
          : "An Anthropic API key begins with sk-ant-api.",
    probe: (key) => ({ url: "https://api.anthropic.com/v1/models?limit=1", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }),
    refused: (status) => status === 401 || status === 403,
  },
  codex: {
    label: "OpenAI",
    keysPage: "https://platform.openai.com/api-keys",
    problem: (key) => (key.startsWith("sk-ant-") ? "That is an Anthropic key." : key.startsWith("sk-") ? null : "An OpenAI API key begins with sk-."),
    probe: (key) => ({ url: "https://api.openai.com/v1/models", headers: { authorization: `Bearer ${key}` } }),
    // a restricted key may draw but not list the models: OpenAI answers that with a 403
    refused: (status) => status === 401,
    alsoGood: 403,
  },
  gemini: {
    label: "Google (Gemini)",
    keysPage: "https://aistudio.google.com/apikey",
    problem: () => null,
    probe: (key) => ({ url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": key } }),
    refused: (status) => status === 400 || status === 401 || status === 403,
  },
};

const CHECK_MS = 10_000;

/** Returns the key as it should be kept. Throws an AccountError if it is no good, or can't be checked now. */
export async function checkKey(provider: Linkable, given: string, ask: typeof fetch = fetch): Promise<string> {
  const { label, problem, probe, refused, alsoGood } = SERVICES[provider];
  const key = given.trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) throw new AccountError("That doesn't look like an API key. Copy the whole key and paste it again.");
  const wrong = problem(key);
  if (wrong) throw new AccountError(wrong);
  const { url, headers } = probe(key);
  let status: number;
  let ok: boolean;
  try {
    const res = await ask(url, { headers, redirect: "error", signal: AbortSignal.timeout(CHECK_MS) });
    await res.body?.cancel();
    ({ status, ok } = res);
  } catch {
    throw new AccountError(`${label} could not be reached to check the key. Try again in a moment.`);
  }
  if (refused(status)) throw new AccountError(`${label} did not accept that key. Check that it is complete and has not been revoked.`);
  if (!ok && status !== alsoGood) throw new AccountError(`${label} could not check the key just now (it answered with error ${status}). Try again in a moment.`);
  return key;
}

/** Where a user's drawings get their key for a service. */
export function keySource(accounts: Accounts, userId: string, provider: Linkable): KeySource {
  const { label } = SERVICES[provider];
  return {
    key: () => accounts.key(userId, provider),
    hint: `To draw with this model, <a href="#account">link an API key for ${label}</a>.`,
    missing: `${label} could not be reached: there is no working API key. Open Account and link one, then send a message to carry on.`,
  };
}
