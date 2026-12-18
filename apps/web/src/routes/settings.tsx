// `/w/:slug/settings` (UI layout spec §7): the settings sub-nav inside the content pane and the page
// it opens, one column of at most 640px. Only the pages that exist are listed (Profile, for everyone, then
// Members, Projects and Labels; the rest later). From 768px the sub-nav is a column on the left; below,
// a row of tabs under the header.
import { Link, Navigate, Outlet, useParams } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useWorkspace } from "@/lib/workspace-runtime";

const PAGES = [
  { to: "/w/$slug/settings/profile", name: "Profile" },
  { to: "/w/$slug/settings/members", name: "Members" },
  { to: "/w/$slug/settings/projects", name: "Projects" },
  { to: "/w/$slug/settings/labels", name: "Labels" },
  { to: "/w/$slug/settings/agents", name: "Connected agents" },
  { to: "/w/$slug/settings/import", name: "Import & Export" },
] as const;

const TAB =
  "flex shrink-0 items-center rounded-md px-2 text-sm outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring h-touch md:h-nav md:pointer-coarse:h-touch aria-[current=page]:bg-selected aria-[current=page]:font-semibold";

export function SettingsLayout() {
  const { slug } = useParams({ from: "/w/$slug" });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-header shrink-0 items-center border-b px-4">
        <h1 className="truncate text-lg font-bold">Settings</h1>
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <nav aria-label="Settings" className="shrink-0 border-b md:w-44 md:border-r md:border-b-0">
          <ul className="flex gap-1 overflow-x-auto px-2 py-1.5 md:flex-col md:gap-0 md:px-2 md:py-3">
            {PAGES.map((p) => (
              <li key={p.to}>
                <Link to={p.to} params={{ slug }} className={TAB} activeProps={{ "aria-current": "page" }}>
                  {p.name}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[640px] px-4 pt-6 pb-16 md:mx-0 md:px-8">
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
}

/** `/w/:slug/settings` opens its first page, the one every member can use. */
export function SettingsIndex() {
  const { slug } = useParams({ from: "/w/$slug" });
  return <Navigate to="/w/$slug/settings/profile" params={{ slug }} replace />;
}

/** One settings section: a title, an optional line under it, then its content. */
export function SettingsSection({
  title,
  description,
  action,
  children,
  labelledBy,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  labelledBy: string;
}) {
  return (
    <section aria-labelledby={labelledBy} className="flex flex-col gap-4 border-t pt-6 first:border-t-0 first:pt-0">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 id={labelledBy} className="text-[0.9375rem] font-bold">
            {title}
          </h2>
          {description !== undefined && <p className="text-sm text-ink-2">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** What a member who cannot manage this page sees instead of it. */
export function ManagersOnly({ what }: { what: string }) {
  const { workspace } = useWorkspace();
  return (
    <p className="text-sm text-ink-2">
      Only owners and admins of {workspace.name} manage {what}.
    </p>
  );
}
