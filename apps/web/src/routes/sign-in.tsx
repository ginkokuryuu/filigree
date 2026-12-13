// `/sign-in` (UI layout spec §7): a centred card with the product name and one button per configured
// provider. Sign-in is Google and GitHub only; the buttons start the Worker's OAuth flow.
import { Navigate } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { me, meConfirmed } from "@/lib/session";
import { beginSignIn } from "@/lib/workspace-runtime";

type Provider = "google" | "github";
const LABELS: Record<Provider, string> = { google: "Continue with Google", github: "Continue with GitHub" };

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
    <div className="grid min-h-dvh place-items-center bg-background p-4">
      <main className="flex w-full max-w-sm flex-col overflow-hidden rounded-md border border-t-0 bg-card text-card-foreground">
        <div aria-hidden className="neat-line" />
        <div className="flex flex-col gap-6 p-8">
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
                  <a href={`/api/auth/${p}`}>{LABELS[p]}</a>
                </Button>
              ))}
          </div>
        </div>
      </main>
    </div>
  );
});
