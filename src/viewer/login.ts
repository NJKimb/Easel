// The page a hosted Easel shows to whoever isn't signed in: signing in, and signing up.

import { $ } from "./dom.js";
import { problem } from "./recordings.js";

const email = $<HTMLInputElement>("email");
const password = $<HTMLInputElement>("password");
const code = $<HTMLInputElement>("code");
const go = $<HTMLButtonElement>("door-go");

let signingUp = false;
/** null until the site has said */
let needsCode: boolean | null = null;

function showCode(): void {
  $("code-field").classList.toggle("hidden", !signingUp || needsCode === false);
  code.required = signingUp && needsCode === true;
}

function show(): void {
  const name = signingUp ? "Create an account" : "Sign in";
  $("door-title").textContent = name;
  go.textContent = signingUp ? "Create account" : "Sign in";
  $("door-ask").textContent = signingUp ? "Already have an account?" : "New here?";
  $("door-switch").textContent = signingUp ? "Sign in" : "Create an account";
  document.title = signingUp ? "Create an Easel account" : "Sign in to Easel";
  $("password-hint").classList.toggle("hidden", !signingUp);
  showCode();
  password.autocomplete = signingUp ? "new-password" : "current-password";
  if (signingUp) password.minLength = 10;
  else password.removeAttribute("minlength");
  complain(null);
}

function complain(why: string | null): void {
  $("door-error").textContent = why ?? "";
  $("door-error").classList.toggle("hidden", !why);
}

$("door-switch").addEventListener("click", () => {
  signingUp = !signingUp;
  show();
  (email.value ? password : email).focus();
});

$("door").addEventListener("submit", async (e) => {
  e.preventDefault();
  complain(null);
  go.disabled = true;
  try {
    const res = await fetch(signingUp ? "/auth/signup" : "/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: email.value, password: password.value, code: code.value }),
    });
    if (res.ok) return location.reload();
    complain(await problem(res));
  } catch {
    complain("Easel could not be reached. Check your connection and try again.");
  }
  go.disabled = false;
});

fetch("/auth/options")
  .then((res) => res.json())
  .then((options: { needsCode?: boolean }) => {
    needsCode = options.needsCode ?? null;
    showCode();
  })
  .catch(() => undefined);
go.disabled = false;
email.focus();
