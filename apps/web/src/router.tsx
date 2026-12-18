// The route tree (code-based). Every route component is bundled (no lazy routes), so a click never
// waits for a chunk, and every workspace route renders from the local store. Workspace details (name, slug,
// role) come from the cached `/api/me` (lib/session.ts) and the store's members: a navigation makes no
// request. Each page's component is `timed`: its commit ends the click-to-page measure (perf/nav-timing.ts).
import { createRootRoute, createRoute, createRouter, Outlet, useMatch, useNavigate } from "@tanstack/react-router";
import { useEffect, type ComponentType } from "react";
import { routerErrorOptions } from "@/components/error-page";
import { WorkspaceLayout } from "@/components/shell/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { useMediaQuery, WIDE } from "@/lib/use-media-query";
import { announceDiscarded, installSessionListener, startSession } from "@/lib/workspace-runtime";
import { installNavTiming, useNavEnd } from "@/perf/nav-timing";
import { InboxPage, validateInboxSearch } from "@/routes/inbox";
import { InvitePage } from "@/routes/invite.$token";
import { IssuePage } from "@/routes/issue.$key";
import { IssuesPage, MyIssuesPage, validateIssuesSearch, validateMyIssuesSearch } from "@/routes/issues";
import { SettingsIndex, SettingsLayout } from "@/routes/settings";
import { AgentsPage } from "@/routes/settings.agents";
import { ImportPage } from "@/routes/settings.import";
import { LabelsPage } from "@/routes/settings.labels";
import { MembersPage } from "@/routes/settings.members";
import { ProfilePage } from "@/routes/settings.profile";
import { ProjectsPage } from "@/routes/settings.projects";
import { SignInPage } from "@/routes/sign-in";
import { TrashPage } from "@/routes/trash";
import { WorkspacesPage } from "@/routes/workspaces";

function Root() {
  const navigate = useNavigate();
  // Another tab signed out or signed in as someone else: this tab stops syncing and goes to sign-in.
  useEffect(() => installSessionListener(() => void navigate({ to: "/sign-in" })), [navigate]);
  // After a fresh sign-in: the unsent changes the previous session's end discarded (B-M2). After the
  // toaster below has mounted (a parent's effect runs after its children's).
  useEffect(() => announceDiscarded(), []);
  // `nav-start` on the pointerdown, or the Enter, of any link.
  useEffect(() => installNavTiming(), []);
  // Toasts sit bottom-right; on phones, bottom-centre (UI layout spec §6).
  const wide = useMediaQuery(WIDE);
  return (
    <>
      <Outlet />
      <Toaster position={wide ? "bottom-right" : "bottom-center"} />
    </>
  );
}

/**
 * A page (a leaf route's component) that ends the click-to-page measure: from its `useLayoutEffect`, on the
 * commit that first shows it and on each commit that shows it for other params or search (one issue to the
 * next, the Inbox's pane). Keyed by the route's own match, which changes in the same commit as the page
 * (the location changes earlier, before the page renders).
 */
function timed(Page: ComponentType) {
  function TimedPage() {
    useNavEnd(useMatch({ strict: false, select: (m) => `${m.id}?${JSON.stringify(m.search)}` }));
    return <Page />;
  }
  TimedPage.displayName = `Timed(${Page.displayName ?? Page.name})`;
  return TimedPage;
}

const rootRoute = createRootRoute({ component: Root });

const signInRoute = createRoute({ getParentRoute: () => rootRoute, path: "/sign-in", component: timed(SignInPage) });

const workspacesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: timed(WorkspacesPage) });

const inviteRoute = createRoute({ getParentRoute: () => rootRoute, path: "/invite/$token", component: timed(InvitePage) });

const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug", component: WorkspaceLayout });

const issuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/issues",
  validateSearch: validateIssuesSearch,
  component: timed(IssuesPage),
});

const myIssuesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/my-issues",
  validateSearch: validateMyIssuesSearch,
  component: timed(MyIssuesPage),
});

const inboxRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: "/inbox",
  validateSearch: validateInboxSearch,
  component: timed(InboxPage),
});

const issueRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/issue/$key", component: timed(IssuePage) });

const trashRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/trash", component: timed(TrashPage) });

const settingsRoute = createRoute({ getParentRoute: () => workspaceRoute, path: "/settings", component: SettingsLayout });
const settingsIndexRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/", component: timed(SettingsIndex) });
const settingsProfileRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/profile", component: timed(ProfilePage) });
const settingsMembersRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/members", component: timed(MembersPage) });
const settingsProjectsRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/projects", component: timed(ProjectsPage) });
const settingsLabelsRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/labels", component: timed(LabelsPage) });
const settingsAgentsRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/agents", component: timed(AgentsPage) });
const settingsImportRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/import", component: timed(ImportPage) });

const routeTree = rootRoute.addChildren([
  signInRoute,
  workspacesRoute,
  inviteRoute,
  workspaceRoute.addChildren([
    issuesRoute,
    myIssuesRoute,
    inboxRoute,
    issueRoute,
    trashRoute,
    settingsRoute.addChildren([settingsIndexRoute, settingsProfileRoute, settingsMembersRoute, settingsProjectsRoute, settingsLabelsRoute, settingsAgentsRoute, settingsImportRoute]),
  ]),
]);

// Before the router reads the location: it drops the OAuth callback's sign-in marker from the URL.
void startSession();

// A route that throws while rendering is reported and shows the error page (components/error-page.tsx).
export const router = createRouter({ routeTree, ...routerErrorOptions });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
