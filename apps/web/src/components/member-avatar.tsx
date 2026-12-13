import { observer } from "mobx-react-lite";
import { useState } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { shownImage } from "@/lib/session";
import { cn, initialOf } from "@/lib/utils";

/**
 * A person's avatar: their image, else their initial. With no person, an empty dashed circle ("unassigned").
 * An uploaded avatar's URL is not shown while the deployment has no file storage (`shownImage`).
 * `fallbackImage`: shown when `image` cannot be read (the user's own uploaded avatar past the monthly
 * read cap falls back to their provider's picture); without one, the initial shows.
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
  const [failed, setFailed] = useState<string | null>(null);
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
  const primary = shownImage(image);
  const src = primary !== null && failed === primary ? shownImage(fallbackImage) : primary;
  return (
    <Avatar {...a11y} size={size} className={className}>
      {src ? (
        <AvatarImage
          key={src}
          src={src}
          alt=""
          onLoadingStatusChange={(status) => {
            if (status === "error" && src === primary) setFailed(primary);
          }}
        />
      ) : null}
      <AvatarFallback className="bg-accent text-[10px] font-bold text-ink group-data-[size=sm]/avatar:text-[10px]">{initialOf(name)}</AvatarFallback>
    </Avatar>
  );
});
