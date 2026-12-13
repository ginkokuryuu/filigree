// The route tree (code-based). Every route component is bundled (no lazy routes), so a click never
// waits for a chunk, and every workspace route renders from the local store.
import { createRootRoute, createRoute, createRouter, Outlet } from "@tanstack/react-router";
import { WorkspaceLayout } from "@/components/shell/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { IssuePage } from "@/routes/issue.$key";
import { IssuesPage, validateIssuesSearch } from "@/routes/issues";
import { SignInPage } from "@/routes/sign-in";
import { WorkspacesPage } from "@/routes/workspaces";

function Root() {
  return (
    <>
      <Outlet />
      <Toaster position="bottom-right" />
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

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
