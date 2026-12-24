// The account dialog of a hosted Easel: linking API keys, the password, signing out, and
// deleting the account. On an Easel of one's own there is no account, and none of this shows.

import type { AccountInfo, LinkedService } from "../shared/account.js";
import { $, el } from "./dom.js";
import { problem } from "./recordings.js";

const dialog = $<HTMLDialogElement>("account");
let hosted = false;
/** this is an Easel of the person's own, where nobody signs in */
let local = false;

/** Called with every hello: whether this Easel has accounts. */
export function showAccount(on: boolean): void {
  local = !on;
  if (on === hosted) return;
  hosted = on;
  $("account-btn").classList.toggle("hidden", !on);
  $("discard-where").classList.toggle("hidden", on);
  $("discard-gone").classList.toggle("hidden", !on);
  $("discard-title").textContent = on ? "Delete this drawing?" : "Move this drawing to the trash?";
  $("discard-yes").textContent = on ? "Delete it" : "Move to trash";
  if (on) void greet();
}

/** The connection went away. If that is because the sign-in is over, go to the front door. */
export async function checkSignedIn(): Promise<void> {
  if (local) return; // but it may also be over before the first hello
  const res = await fetch("/api/account").catch(() => null);
  if (res?.status === 401) location.reload();
}

/** A new user has nothing to draw with yet, so begin with linking a key. */
async function greet(): Promise<void> {
  const info = await load().catch(() => null);
  if (info && !info.toolsSince && !info.services.some((s) => s.ending) && !dialog.open) open(info);
}

async function ask(path: string, method: string, body?: object): Promise<Response> {
  const res = await fetch(path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }).catch(() => null);
  if (!res) throw new Error("Easel could not be reached. Try again in a moment.");
  if (res.status === 401) location.reload(); // the sign-in is over
  if (!res.ok) throw new Error(await problem(res));
  return res;
}

const load = async () => (await (await ask("/api/account", "GET")).json()) as AccountInfo;

function open(info: AccountInfo): void {
  $("account-email").textContent = info.email;
  $("account-keys").replaceChildren(...info.services.map(serviceRow));
  showTools(info);
  say(null);
  if (!dialog.open) dialog.showModal();
}

async function openFresh(): Promise<void> {
  try {
    open(await load());
  } catch (err) {
    if (!dialog.open) dialog.showModal();
    say((err as Error).message);
  }
}

/** What went wrong with the account as a whole. */
function say(problem: string | null): void {
  $("account-message").textContent = problem ?? "";
  $("account-message").classList.toggle("hidden", !problem);
}

/** Do something for a form: hold its buttons meanwhile, and say what went wrong. */
async function busy(form: HTMLElement, message: HTMLElement, job: () => Promise<string | void>): Promise<void> {
  const buttons = form.querySelectorAll("button");
  for (const b of buttons) b.disabled = true;
  message.className = "hint muted hidden";
  try {
    const said = await job();
    message.textContent = said ?? "";
    message.classList.toggle("hidden", !said);
  } catch (err) {
    message.textContent = (err as Error).message;
    message.className = "hint";
  }
  for (const b of buttons) b.disabled = false;
}

// ---------------------------------------------------------------- the person's own tools

let mcpUrl = "";

function showTools(info: AccountInfo): void {
  mcpUrl = info.mcpUrl;
  $("tools-message").classList.add("hidden");
  const on = info.toolsSince !== null;
  $("tools-state").textContent = on ? "Token made" : "Not set up";
  if (on) $("tools-state").textContent += ` on ${new Date(info.toolsSince!).toLocaleDateString()}`;
  $("tools-new").textContent = on ? "Make a new token" : "Set up";
  $("tools-drop").classList.toggle("hidden", !on);
}

/** What to type for each tool. The token has only letters, digits, - and _, so it needs no quoting. */
export function toolCommands(url: string, token: string): { tool: string; how: string; text: string }[] {
  return [
    { tool: "Claude Code", how: "In a terminal (if easel is there already, first run: claude mcp remove --scope user easel):", text: `claude mcp add --transport http --scope user easel "${url}" --header "Authorization: Bearer ${token}"` },
    { tool: "Codex", how: "Add to ~/.codex/config.toml, in place of an [mcp_servers.easel] that is there already:", text: `[mcp_servers.easel]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }\ntool_timeout_sec = 300` },
    { tool: "Antigravity CLI (agy)", how: "In a terminal:", text: `agy mcp add --type http -H "Authorization: Bearer ${token}" easel "${url}"` },
  ];
}

/** What was asked for is done by now, so if this fails there is nothing to complain about. */
const refreshTools = () => load().then(showTools, () => undefined);

function setupSteps(token: string): HTMLElement[] {
  return toolCommands(mcpUrl || `${location.origin}/mcp`, token).map(({ tool, how, text }) => {
    const step = el("div", "tool-step");
    const head = el("div", "service-head");
    const copy = el("button", "", "Copy");
    copy.type = "button";
    copy.setAttribute("aria-label", `Copy the setup for ${tool}`);
    copy.addEventListener("click", () => {
      // where that isn't allowed, select it, so the person can
      const select = () => getSelection()?.selectAllChildren(code);
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => (copy.textContent = "Copied"), select);
      else select();
    });
    head.append(el("b", "", tool), copy);
    const code = el("pre", "", text);
    code.tabIndex = 0;
    step.append(head, el("p", "account-note", how), code);
    return step;
  });
}

function initTools(): void {
  const box = $("account-tools");
  const setup = $("tools-setup");
  $("tools-new").addEventListener("click", () => {
    void busy(box, $("tools-message"), async () => {
      const { token } = (await (await ask("/api/account/tools", "POST")).json()) as { token: string };
      $("tools-commands").replaceChildren(...setupSteps(token));
      setup.classList.remove("hidden");
      await refreshTools();
    });
  });
  $("tools-drop").addEventListener("click", () => {
    void busy(box, $("tools-message"), async () => {
      await ask("/api/account/tools", "DELETE");
      hideSetup();
      await refreshTools();
    });
  });
}

/** The token doesn't stay on the page once the person is done with it. */
function hideSetup(): void {
  $("tools-setup").classList.add("hidden");
  $("tools-commands").replaceChildren();
}

/** One service: the key that is linked, or a box to paste one in. */
function serviceRow(s: LinkedService): HTMLElement {
  const row = el("form", "service");
  row.autocomplete = "off";
  const head = el("div", "service-head");
  head.append(el("b", "", s.label));
  const message = el("p", "hint hidden");
  message.setAttribute("role", "alert");
  const path = `/api/account/keys/${s.id}`;
  /** only this row: a key may be waiting in another */
  const again = async () => {
    const now = (await load()).services.find((other) => other.id === s.id);
    if (now) row.replaceWith(serviceRow(now));
  };

  if (s.ending) {
    head.append(el("span", "linked", `Linked, ends in ${s.ending}`));
    const remove = el("button", "", "Unlink");
    remove.type = "button";
    remove.setAttribute("aria-label", `Unlink ${s.label}`);
    remove.addEventListener("click", () => void busy(row, message, () => ask(path, "DELETE").then(again)));
    head.append(remove);
    row.append(head, message);
    return row;
  }

  const where = el("a", "", "Get a key");
  where.href = s.keysPage;
  where.target = "_blank";
  where.rel = "noopener noreferrer";
  where.setAttribute("aria-label", `Get a key for ${s.label}`);
  head.append(where);
  const line = el("div", "service-line");
  const key = el("input");
  key.type = "password"; // so it doesn't show on a shared screen
  key.autocomplete = "off";
  key.required = true;
  key.placeholder = "Paste an API key";
  key.setAttribute("aria-label", `API key for ${s.label}`);
  const link = el("button", "", "Link");
  link.type = "submit";
  line.append(key, link);
  row.append(head, line, message);
  row.addEventListener("submit", (e) => {
    e.preventDefault();
    void busy(row, message, async () => {
      await ask(path, "PUT", { key: key.value });
      key.value = "";
      await again();
    });
  });
  return row;
}

export function initAccount(): void {
  initTools();
  $("account-btn").addEventListener("click", () => void openFresh());
  $("account-close").addEventListener("click", () => dialog.close());
  // the start form's hints link here
  $("setup-hints").addEventListener("click", (e) => {
    if (!(e.target as Element).closest('a[href="#account"]')) return;
    e.preventDefault();
    void openFresh();
  });

  const out = $<HTMLButtonElement>("account-out");
  out.addEventListener("click", async () => {
    out.disabled = true;
    say(null);
    try {
      await ask("/auth/logout", "POST");
      location.reload();
    } catch (err) {
      say(`You are still signed in. ${(err as Error).message}`);
    }
    out.disabled = false;
  });

  const password = $<HTMLFormElement>("account-password");
  password.addEventListener("submit", (e) => {
    e.preventDefault();
    const [current, next] = ["account-current", "account-next"].map((id) => $<HTMLInputElement>(id).value);
    void busy(password, $("account-password-message"), async () => {
      await ask("/api/account/password", "POST", { current, next });
      password.reset();
      hideSetup(); // that token is gone too
      await refreshTools();
      return "Your password is changed, and you are signed out everywhere else. Tools you had connected need a new token.";
    });
  });

  const remove = $<HTMLFormElement>("account-delete");
  remove.addEventListener("submit", (e) => {
    e.preventDefault();
    void busy(remove, $("account-delete-message"), async () => {
      await ask("/api/account/delete", "POST", { password: $<HTMLInputElement>("account-delete-password").value });
      location.reload();
    });
  });
  dialog.addEventListener("close", () => {
    hideSetup();
    $("account-keys").replaceChildren(); // with whatever was pasted there
    for (const form of [password, remove]) form.reset();
    for (const more of dialog.querySelectorAll("details")) more.open = false;
    for (const id of ["account-password-message", "account-delete-message"]) $(id).classList.add("hidden");
  });
}
