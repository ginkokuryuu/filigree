// The spike's only page: a throwaway harness for the manual sign-in, not product UI.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Filigree auth spike</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; color: #1b1b1f; background: #fafaf9; }
  fieldset { border: 1px solid #e2e2e6; border-radius: 6px; margin: 0 0 1rem; }
  button { font: inherit; padding: .5rem .9rem; margin: 0 .5rem .5rem 0; border: 1px solid #c8c8cc; border-radius: 6px; background: #fff; cursor: pointer; }
  button:hover { background: #f0f0f2; }
  pre { background: #fff; border: 1px solid #e2e2e6; border-radius: 6px; padding: .75rem; overflow-x: auto; white-space: pre-wrap; }
  .err { color: #a4262c; }
</style>
</head>
<body>
<h1>Filigree auth spike (0.10)</h1>
<p>Temporary page on the staging host. It tests Better Auth sign-in; nothing here is the real app.</p>
<p id="error" class="err"></p>
<fieldset>
  <legend>Auth variant (for the CPU measurement)</legend>
  <label><input type="radio" name="variant" value="request"> A: new instance per request (plan)</label><br>
  <label><input type="radio" name="variant" value="isolate"> B: one instance per isolate</label>
</fieldset>
<fieldset>
  <legend>Fallback (Arctic + own sessions)</legend>
  <button id="rgoogle">Fallback: sign in with Google</button>
  <button id="rgithub">Fallback: sign in with GitHub</button><br>
  <button id="rwhoami">Fallback: who am I</button>
  <button id="rsignout">Fallback: sign out</button>
</fieldset>
<p>
  <button id="google">Sign in with Google</button>
  <button id="github">Sign in with GitHub</button>
</p>
<p>
  <button id="whoami">Who am I</button>
  <button id="signout">Sign out</button>
</p>
<pre id="out">Not checked yet.</pre>
<script>
  const out = document.getElementById("out");
  const current = (document.cookie.match(/(?:^|; )spike_variant=([a-z]+)/) || [])[1] || "request";
  for (const r of document.querySelectorAll("input[name=variant]")) {
    r.checked = r.value === current;
    r.onchange = () => { document.cookie = "spike_variant=" + r.value + "; path=/; secure; samesite=lax; max-age=86400"; };
  }
  if (!document.cookie.includes("spike_variant=")) document.cookie = "spike_variant=request; path=/; secure; samesite=lax; max-age=86400";
  const err = new URLSearchParams(location.search).get("error");
  if (err) document.getElementById("error").textContent = "Sign-in error: " + err;

  async function signIn(provider) {
    const res = await fetch("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, callbackURL: "/", errorCallbackURL: "/" }),
    });
    const body = await res.json();
    if (body.url) location.href = body.url;
    else out.textContent = "sign-in failed: " + res.status + " " + JSON.stringify(body);
  }

  async function whoami() {
    const res = await fetch("/api/auth/get-session");
    const s = await res.json();
    if (!s) { out.textContent = "Signed out."; return; }
    const acc = await (await fetch("/api/auth/list-accounts")).json();
    out.textContent = JSON.stringify({
      userId: s.user.id,
      name: s.user.name,
      email: s.user.email,
      emailVerified: s.user.emailVerified,
      accounts: Array.isArray(acc) ? acc.map((a) => a.providerId) : acc,
      sessionExpires: s.session.expiresAt,
    }, null, 2);
  }

  async function signOut() {
    const res = await fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    out.textContent = "sign-out: " + res.status;
    await whoami();
  }

  async function rawSignIn(provider) {
    const res = await fetch("/api/spike/raw-start/" + provider, { method: "POST" });
    const body = await res.json();
    if (body.url) location.href = body.url;
    else out.textContent = "fallback sign-in failed: " + res.status;
  }
  async function rawWhoami() {
    const s = await (await fetch("/api/spike/raw-me")).json();
    out.textContent = s ? "Fallback session:\\n" + JSON.stringify(s, null, 2) : "Fallback: signed out.";
  }
  async function rawSignOut() {
    await fetch("/api/spike/raw-sign-out", { method: "POST" });
    await rawWhoami();
  }
  document.getElementById("rgoogle").onclick = () => rawSignIn("google");
  document.getElementById("rgithub").onclick = () => rawSignIn("github");
  document.getElementById("rwhoami").onclick = rawWhoami;
  document.getElementById("rsignout").onclick = rawSignOut;
  document.getElementById("google").onclick = () => signIn("google");
  document.getElementById("github").onclick = () => signIn("github");
  document.getElementById("whoami").onclick = whoami;
  document.getElementById("signout").onclick = signOut;
  if (location.search.includes("fallback")) rawWhoami(); else whoami();
</script>
</body>
</html>`;
