// Perf-headroom round 2 (user ruling 2026-12-15, "Activity a frame later"): a part of a page that is not needed
// in its first frame renders in the frame after it. The issue page paints its header, title, description and
// properties first; its activity (the comments and the comment box) follows one frame later, so the click-to-page
// frame does not render or lay out a long comment thread.
import { useEffect, useState } from "react";
import { afterNextFrame } from "./nav-timing";

/**
 * False on the first commit, true from the first task after the frame that paints it (`afterNextFrame`: a rAF,
 * then a task, so the update is never folded into the first commit or its frame). Once true, it stays true for the
 * component's life; a remount (a component keyed by issue) starts again from false.
 */
export function useAfterFirstPaint(): boolean {
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    let live = true;
    afterNextFrame(() => {
      if (live) setPainted(true);
    });
    return () => {
      live = false;
    };
  }, []);
  return painted;
}
