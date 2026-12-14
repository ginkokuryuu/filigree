import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { rootErrorOptions } from "./components/error-page";
import "./index.css";
import { installErrorReporting, routePattern } from "./perf/report-errors";
import { router } from "./router";

// Uncaught errors, errors a boundary caught, and local store write failures go to /api/client-errors (Task 2.9),
// labelled with the route's pattern (never its URL) and the build id.
installErrorReporting({ release: __FILIGREE_RELEASE__, route: () => routePattern(router.state.matches) });

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root, rootErrorOptions).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
