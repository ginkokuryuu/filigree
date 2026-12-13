import { UserRound } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn, initialOf } from "@/lib/utils";

/** A person's avatar: their image, else their initial. With no person, a muted "unassigned" mark. */
export function MemberAvatar({
  name,
  image,
  size = "sm",
  className,
  label,
}: {
  name: string | null;
  image?: string | null;
  size?: "sm" | "default";
  className?: string;
  /** The accessible name; omit when the name is shown beside the avatar. */
  label?: string;
}) {
  const a11y = label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label };
  if (name === null) {
    return (
      <span
        {...a11y}
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/50 text-muted-foreground",
          size === "sm" ? "size-6" : "size-8",
          className,
        )}
      >
        <UserRound className="size-3.5" />
      </span>
    );
  }
  return (
    <Avatar {...a11y} size={size} className={className}>
      {image ? <AvatarImage src={image} alt="" /> : null}
      <AvatarFallback className="font-medium">{initialOf(name)}</AvatarFallback>
    </Avatar>
  );
}
