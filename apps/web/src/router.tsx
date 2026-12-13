// The route tree (code-based). Every route component is bundled (no lazy routes), so a click never
// waits for a chunk, and every workspace route renders from the local store.
import { createRootRoute, createRoute, createRouter, Outlet, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { WorkspaceLayout } from "@/components/shell/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { useMediaQuery, WIDE } from "@/lib/use-media-query";
import { installSessionListener, startSession } from "@/lib/workspace-runtime";
import { IssuePage } from "@/routes/issue.$key";
import { IssuesPage, validateIssuesSearch } from "@/routes/issues";
import { SignInPage } from "@/routes/sign-in";
import { WorkspacesPage } from "@/routes/workspaces";

function Root() {
  const navigate = useNavigate();
  // Another tab signed out or signed in as someone else: this tab stops syncing and goes to sign-in.
  useEffect(() => installSessionListener(() => void navigate({ to: "/sign-in" })), [navigate]);
  // Toasts sit bottom-right; on phones, bottom-centre (UI layout spec §6).
  const wide = useMediaQuery(WIDE);
  return (
    <>
      <Outlet />
      <Toaster position={wide ? "bottom-right" : "bottom-center"} />
    </>
  );
}

const rootRoute = createRootRoute({ component: Root });

const signInRoute = createRoute({ getParentRoute: () => rootRoute, path: "/sign-in", component: SignInPage });

const workspacesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: WorkspacesPage });

const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug", component: WorkspaceLayout });

const issuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/issues",
  validateSearch: validateIssuesSearch,
  component: IssuesPage,
});

const issueRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/issue/$key", component: IssuePage });

const routeTree = rootRoute.addChildren([
  signInRoute,
  workspacesRoute,
  workspaceRoute.addChildren([issuesRoute, issueRoute]),
]);

// Before the router reads the location: it drops the OAuth callback's sign-in marker from the URL.
void startSession();

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
