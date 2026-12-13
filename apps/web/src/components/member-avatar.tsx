import { observer } from "mobx-react-lite";
import { useState } from "react";
import { shownImage } from "@/lib/session";
import { cn, initialOf } from "@/lib/utils";

/**
 * Picture URLs that failed to load in this tab: an avatar never asks for one again, it shows the initial (or
 * the fallback picture) at once. Without this, each row or page that showed a broken picture asked again.
 * Cleared when the browser comes back online.
 */
const failedImages = new Set<string>();
// A picture that failed while the network was down gets another try once it is back.
globalThis.addEventListener?.("online", () => failedImages.clear());

/**
 * A person's avatar: their image, else their initial. With no person, an empty dashed circle ("unassigned").
 * An uploaded avatar's URL is not shown while the deployment has no file storage (`shownImage`).
 * `fallbackImage`: shown when `image` cannot be read (the user's own uploaded avatar past the monthly
 * read cap falls back to their provider's picture); without one, the initial shows.
 *
 * Plain elements, no Radix Avatar (Task 2.8: a list row mounts several): the initial is drawn under the
 * picture, hidden once the picture loads, and the picture is dropped if it fails.
 */
export const MemberAvatar = observer(function MemberAvatar({
  name,
  image,
  fallbackImage,
  size = "sm",
  className,
  label,
}: {
  name: string | null;
  image?: string | null;
  fallbackImage?: string | null;
  size?: "sm" | "default";
  className?: string;
  /** The accessible name; omit when the name is shown beside the avatar. */
  label?: string;
}) {
  // Re-renders this avatar when one of its pictures fails (the set itself is not observable).
  const [, setFailures] = useState(0);
  const a11y = label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label };
  if (name === null) {
    return (
      <span
        {...a11y}
        className={cn(
          "shrink-0 rounded-full border-[1.5px] border-dashed border-ink-3",
          size === "sm" ? "size-6" : "size-8",
          className,
        )}
      />
    );
  }
  const src = [shownImage(image), shownImage(fallbackImage)].find((url): url is string => url !== null && !failedImages.has(url));
  return (
    <span
      {...a11y}
      data-slot="avatar"
      data-size={size}
      className={cn(
        "group/avatar relative flex size-8 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken data-[size=sm]:size-6 dark:after:mix-blend-lighten",
        className,
      )}
    >
      {/* Keyed by picture: a new picture starts with its initial shown. */}
      <span
        key={`initial:${src ?? ""}`}
        data-slot="avatar-fallback"
        className="flex size-full items-center justify-center rounded-full bg-accent text-[10px] font-bold text-ink"
      >
        {initialOf(name)}
      </span>
      {src !== undefined && (
        <img
          key={src}
          data-slot="avatar-image"
          src={src}
          alt=""
          className="absolute inset-0 aspect-square size-full rounded-full object-cover"
          // Loaded: the initial goes, as before, so a picture with transparency shows no letter through it.
          onLoad={(e) => {
            const initial = e.currentTarget.previousElementSibling;
            if (initial instanceof HTMLElement) initial.style.visibility = "hidden";
          }}
          onError={() => {
            failedImages.add(src);
            setFailures((n) => n + 1);
          }}
        />
      )}
    </span>
  );
});
