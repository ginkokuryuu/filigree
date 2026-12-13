import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn, initialOf } from "@/lib/utils";

/** A person's avatar: their image, else their initial. With no person, an empty dashed circle ("unassigned"). */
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
          "shrink-0 rounded-full border-[1.5px] border-dashed border-ink-3",
          size === "sm" ? "size-6" : "size-8",
          className,
        )}
      />
    );
  }
  return (
    <Avatar {...a11y} size={size} className={className}>
      {image ? <AvatarImage src={image} alt="" /> : null}
      <AvatarFallback className="bg-accent text-[10px] font-bold text-ink group-data-[size=sm]/avatar:text-[10px]">{initialOf(name)}</AvatarFallback>
    </Avatar>
  );
}
