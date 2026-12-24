/* Signing in, creating an account and setting a new password. Links carry their one-time code after the #, which is never sent to a server. */
const $ = (id) => document.getElementById(id);
const VIEWS = {
  login: { title: "Sign in", button: "Sign in", path: "/api/auth/login" },
  signup: { title: "Create your account", button: "Create account", path: "/api/auth/signup", newPassword: true },
  reset: { title: "Choose a new password", button: "Save password", path: "/api/auth/reset", newPassword: true },
};
let view = "login", linkCode = "", signup = "closed", onePerson = false;

async function send(path, body) {
  const res = await fetch(path, body
    ? { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1" }, body: JSON.stringify(body) }
    : undefined);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || `The request failed (${res.status}).`), json);
  return json;
}

function fail(text) {
  $("error").textContent = text;
  $("error").hidden = !text;
}

function link(text, hash) {
  const a = document.createElement("a");
  a.href = hash;
  a.textContent = text;
  return a;
}

function show() {
  const [name, code = ""] = location.hash.slice(1).split("=");
  view = name === "invite" ? "signup" : VIEWS[name] ? name : "login";
  linkCode = code;
  const v = VIEWS[view];
  document.title = `${v.title} - Gap Guard`;
  $("title").textContent = v.title;
  $("submit").textContent = v.button;
  $("emailField").hidden = view === "reset";
  $("email").required = view !== "reset";
  $("codeField").hidden = true;
  $("code").required = false;
  $("password").autocomplete = v.newPassword ? "new-password" : "current-password";
  $("password").minLength = v.newPassword ? 12 : 0;
  $("passwordLabel").textContent = view === "reset" ? "New password" : "Password";
  $("passwordHint").hidden = !v.newPassword;
  fail("");

  const invited = view === "signup" && signup === "invite" && !linkCode;
  $("form").hidden = view === "signup" && (signup === "closed" || invited);
  $("intro").hidden = view !== "signup" || (!invited && signup !== "closed");
  $("intro").textContent = signup === "closed" ? "New accounts aren't open right now." : "You need an invite link to create an account. Ask the person who runs this copy of Gap Guard for one.";

  if (view === "login") {
    $("other").replaceChildren(...(signup === "closed" ? [] : ["New here? ", link("Create an account", "#signup"), ". "]), onePerson ? "First time here, or forgot your password? In the Gap Guard folder, run: npm run admin -- owner <your email>" : "Forgot your password? Ask the person who runs this copy for a reset link.");
  } else $("other").replaceChildren(link("Back to sign in", "#login"));
}

$("form").onsubmit = async (e) => {
  e.preventDefault();
  fail("");
  $("done").hidden = true;
  $("submit").disabled = true;
  const email = $("email").value, password = $("password").value, code = $("code").value;
  try {
    await send(VIEWS[view].path, { login: { email, password, code }, signup: { email, password, invite: linkCode }, reset: { password, code: linkCode } }[view]);
    if (view !== "reset") return location.replace("/");
    $("password").value = "";
    $("done").textContent = "Your new password is saved. Sign in with it.";
    $("done").hidden = false;
    location.hash = "login";
  } catch (err) {
    if (err.needsCode) {
      const first = $("codeField").hidden;
      $("codeField").hidden = false;
      $("code").required = true;
      $("code").value = "";
      $("code").focus();
      fail(first ? "" : err.message);
    } else fail(err.message);
  } finally {
    $("submit").disabled = false;
  }
};

window.addEventListener("hashchange", show);
send("/api/auth/options").then((o) => { ({ signup, onePerson } = o); $("practice").hidden = o.live; }, () => {}).finally(show);
