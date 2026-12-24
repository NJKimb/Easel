// The account dialog of a hosted Easel: linking API keys, the password, signing out, and
// deleting the account. On an Easel of one's own there is no account, and none of this shows.

import type { AccountInfo, LinkedService } from "../shared/account.js";
import { $, el } from "./dom.js";
import { problem } from "./recordings.js";

const dialog = $<HTMLDialogElement>("account");
let hosted = false;

/** Called with every hello: whether this Easel has accounts. */
export function showAccount(on: boolean): void {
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
  if (!hosted) return;
  const res = await fetch("/api/account").catch(() => null);
  if (res?.status === 401) location.reload();
}

/** A new user has nothing to draw with yet, so begin with linking a key. */
async function greet(): Promise<void> {
  const info = await load().catch(() => null);
  if (info && !info.services.some((s) => s.ending) && !dialog.open) open(info);
}

async function ask(path: string, method: string, body?: object): Promise<Response> {
  const res = await fetch(path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }).catch(() => null);
  if (!res) throw new Error("Easel could not be reached. Try again in a moment.");
  if (!res.ok) throw new Error(await problem(res));
  return res;
}

const load = async () => (await (await ask("/api/account", "GET")).json()) as AccountInfo;

function open(info: AccountInfo): void {
  $("account-email").textContent = info.email;
  $("account-keys").replaceChildren(...info.services.map(serviceRow));
  if (!dialog.open) dialog.showModal();
}

async function openFresh(): Promise<void> {
  try {
    open(await load());
  } catch {
    await checkSignedIn();
  }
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

/** One service: the key that is linked, or a box to paste one in. */
function serviceRow(s: LinkedService): HTMLElement {
  const row = el("form", "service");
  row.autocomplete = "off";
  const head = el("div", "service-head");
  head.append(el("b", "", s.label));
  const message = el("p", "hint hidden");
  message.setAttribute("role", "alert");
  const path = `/api/account/keys/${s.id}`;
  const again = async () => open(await load());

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
    void busy(row, message, () => ask(path, "PUT", { key: key.value }).then(again));
  });
  return row;
}

export function initAccount(): void {
  $("account-btn").addEventListener("click", () => void openFresh());
  $("account-close").addEventListener("click", () => dialog.close());
  // the start form's hints link here
  $("setup-hints").addEventListener("click", (e) => {
    if (!(e.target as Element).closest('a[href="#account"]')) return;
    e.preventDefault();
    void openFresh();
  });

  const out = $("account-out");
  out.addEventListener("click", () => void ask("/auth/logout", "POST").then(() => location.reload(), () => location.reload()));

  const password = $<HTMLFormElement>("account-password");
  password.addEventListener("submit", (e) => {
    e.preventDefault();
    const [current, next] = ["account-current", "account-next"].map((id) => $<HTMLInputElement>(id).value);
    void busy(password, $("account-password-message"), async () => {
      await ask("/api/account/password", "POST", { current, next });
      password.reset();
      return "Your password is changed, and you are signed out everywhere else.";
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
    for (const form of [password, remove]) form.reset();
    for (const more of dialog.querySelectorAll("details")) more.open = false;
    for (const id of ["account-password-message", "account-delete-message"]) $(id).classList.add("hidden");
  });
}
