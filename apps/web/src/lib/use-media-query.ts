import { useSyncExternalStore } from "react";

/** Whether a media query matches, kept current as it changes. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
  );
}

/** Tailwind's `md`: the sidebar is static from here up, a drawer below; toasts move to bottom-right. */
export const WIDE = "(min-width: 768px)";
