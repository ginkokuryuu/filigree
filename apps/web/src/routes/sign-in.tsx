// `/sign-in` (UI layout spec §7): a centred card with the product name and one button per configured
// provider. Sign-in is Google and GitHub only; the buttons start the Worker's OAuth flow. `?next=authorize` (an MCP
// agent's consent page sent the user here, Task 3.9) is passed on to that flow, which returns to the consent page.
import { Navigate } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { me, meConfirmed } from "@/lib/session";
import { beginSignIn } from "@/lib/workspace-runtime";

type Provider = "google" | "github";
const LABELS: Record<Provider, string> = { google: "Continue with Google", github: "Continue with GitHub" };

/** The provider start route, with `next=authorize` when this page was opened with it (the only `next` there is). */
function startHref(p: Provider): string {
  const next = new URLSearchParams(window.location.search).get("next");
  return next === "authorize" ? `/api/auth/${p}?next=authorize` : `/api/auth/${p}`;
}

export const SignInPage = observer(function SignInPage() {
  const [providers, setProviders] = useState<Provider[] | "error" | null>(null);
  useEffect(() => {
    // No cached user or local database outlives a visit here (the next user may be someone else).
    void beginSignIn();
    let live = true;
    fetch("/api/auth/providers")
      .then((r) => (r.ok ? (r.json() as Promise<{ providers: Provider[] }>) : Promise.reject(new Error(String(r.status)))))
      .then(
        (body) => live && setProviders(body.providers.filter((p) => p in LABELS)),
        () => live && setProviders("error"),
      );
    return () => {
      live = false;
    };
  }, []);

  // Only once the server confirmed it: a cached user whose session has ended must stay here.
  const state = me();
  if (meConfirmed() && typeof state === "object" && state !== null) return <Navigate to="/" />;

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <div aria-hidden className="neat-line shrink-0" />
      <div className="grid flex-1 place-items-center p-4">
        <main className="flex w-full max-w-sm flex-col gap-6 rounded-md border bg-card p-8 text-card-foreground">
          <h1 className="text-center text-xl font-bold">Filigree</h1>
          <div className="flex min-h-20 flex-col gap-2">
            {providers === "error" && (
              <p role="alert" className="text-center text-sm text-ink-2">
                Sign-in options couldn't load. Reload the page to try again.
              </p>
            )}
            {Array.isArray(providers) && providers.length === 0 && (
              <p className="text-center text-sm text-ink-2">
                No sign-in provider is set up on this server yet. Its owner adds Google or GitHub credentials to enable
                sign-in.
              </p>
            )}
            {Array.isArray(providers) &&
              providers.map((p) => (
                <Button key={p} variant="outline" size="lg" className="w-full" asChild>
                  <a href={startHref(p)}>{LABELS[p]}</a>
                </Button>
              ))}
          </div>
        </main>
      </div>
    </div>
  );
});
