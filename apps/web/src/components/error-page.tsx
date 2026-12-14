// What a page that crashed shows, and how the crash is reported (final review 2026-12-14). A render error
// in any route is caught by the router's boundary, so it never reaches `window`: `defaultOnCatch` reports it,
// and `defaultErrorComponent` replaces the page (inside the workspace shell, when the shell itself still
// works) with a short message and Reload. React's `onCaughtError` (main.tsx) is the backstop for any other
// boundary; `reportCaughtError` sends each error once, whichever saw it first. No stack and no error text is
// shown: the report carries those.
import { Button } from "@/components/ui/button";
import { reportCaughtError } from "@/perf/report-errors";

export function ErrorPage() {
  return (
    <div className="grid min-h-[60dvh] flex-1 place-items-center p-4">
      <section
        aria-labelledby="error-page-title"
        className="flex w-full max-w-sm flex-col gap-3 rounded-md border bg-card p-8 text-card-foreground"
      >
        <h1 id="error-page-title" className="text-lg font-semibold">
          This page couldn't be shown
        </h1>
        <p className="text-sm text-ink-2">Something went wrong while Filigree drew it. Reload to try again.</p>
        <Button className="mt-3 self-start" onClick={() => window.location.reload()}>
          Reload page
        </Button>
      </section>
    </div>
  );
}

/** The router's crash handling: report, then show `ErrorPage`. */
export const routerErrorOptions = {
  defaultErrorComponent: ErrorPage,
  defaultOnCatch: (error: unknown) => reportCaughtError(error),
};

/** React's backstop for any error boundary (`createRoot`'s options): report, and still log as React would. */
export const rootErrorOptions = {
  onCaughtError: (error: unknown, info: { componentStack?: string | undefined }) => {
    reportCaughtError(error);
    console.error(error, info.componentStack);
  },
};
