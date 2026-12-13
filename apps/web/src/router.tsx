// The route tree (code-based). Every route component is bundled (no lazy routes), so a click never
// waits for a chunk, and every workspace route renders from the local store.
import { createRootRoute, createRoute, createRouter, Outlet, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { WorkspaceLayout } from "@/components/shell/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { useMediaQuery, WIDE } from "@/lib/use-media-query";
import { announceDiscarded, installSessionListener, startSession } from "@/lib/workspace-runtime";
import { InboxPage, validateInboxSearch } from "@/routes/inbox";
import { InvitePage } from "@/routes/invite.$token";
import { IssuePage } from "@/routes/issue.$key";
import { IssuesPage, MyIssuesPage, validateIssuesSearch, validateMyIssuesSearch } from "@/routes/issues";
import { SettingsIndex, SettingsLayout } from "@/routes/settings";
import { LabelsPage } from "@/routes/settings.labels";
import { MembersPage } from "@/routes/settings.members";
import { ProfilePage } from "@/routes/settings.profile";
import { ProjectsPage } from "@/routes/settings.projects";
import { SignInPage } from "@/routes/sign-in";
import { WorkspacesPage } from "@/routes/workspaces";

function Root() {
  const navigate = useNavigate();
  // Another tab signed out or signed in as someone else: this tab stops syncing and goes to sign-in.
  useEffect(() => installSessionListener(() => void navigate({ to: "/sign-in" })), [navigate]);
  // After a fresh sign-in: the unsent changes the previous session's end discarded (B-M2). After the
  // toaster below has mounted (a parent's effect runs after its children's).
  useEffect(() => announceDiscarded(), []);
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

const inviteRoute = createRoute({ getParentRoute: () => rootRoute, path: "/invite/$token", component: InvitePage });

const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug", component: WorkspaceLayout });

const issuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/issues",
  validateSearch: validateIssuesSearch,
  component: IssuesPage,
});

const myIssuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/my-issues",
  validateSearch: validateMyIssuesSearch,
  component: MyIssuesPage,
});

const inboxRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/inbox",
  validateSearch: validateInboxSearch,
  component: InboxPage,
});

const issueRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/issue/$key", component: IssuePage });

const settingsRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/settings", component: SettingsLayout });
const settingsIndexRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/", component: SettingsIndex });
const settingsProfileRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/profile", component: ProfilePage });
const settingsMembersRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/members", component: MembersPage });
const settingsProjectsRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/projects", component: ProjectsPage });
const settingsLabelsRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/labels", component: LabelsPage });

const routeTree = rootRoute.addChildren([
  signInRoute,
  workspacesRoute,
  inviteRoute,
  workspaceRoute.addChildren([
    issuesRoute,
    myIssuesRoute,
    inboxRoute,
    issueRoute,
    settingsRoute.addChildren([settingsIndexRoute, settingsProfileRoute, settingsMembersRoute, settingsProjectsRoute, settingsLabelsRoute]),
  ]),
]);

// Before the router reads the location: it drops the OAuth callback's sign-in marker from the URL.
void startSession();

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
