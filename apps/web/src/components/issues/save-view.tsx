// Saving the query bar's query as a view (Task 3.7): a name, and whether the whole workspace sees it. The query is
// saved exactly as typed, even one that does not parse (the bar shows its error when the view opens). Saved views
// are listed under Views in the sidebar, private ones first.
import { savedSearchName } from "@filigree/domain";
import { Bookmark } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useWorkspace } from "@/lib/workspace-runtime";
import { uuidv7 } from "@/sync/sync-client";

export function SaveViewButton({ query }: { query: string }) {
  const { client } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const nameId = useId();
  const sharedId = useId();
  const valid = savedSearchName.safeParse(name).success;
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    client.mutate([{ kind: "savedSearch.create", savedSearchId: uuidv7(), name: name.trim(), query, shared }]);
    setOpen(false);
    setName("");
    setShared(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Save as a view" title="Save as a view" disabled={query.trim() === ""}>
          <Bookmark aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 gap-3">
        <form onSubmit={save} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-sm font-semibold">
              View name
            </label>
            <Input id={nameId} value={name} maxLength={100} autoFocus placeholder="My open bugs" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={sharedId} className="text-sm">
              Share with the workspace
            </label>
            <Switch id={sharedId} checked={shared} onCheckedChange={setShared} />
          </div>
          <p className="truncate text-xs text-ink-2" title={query}>
            {query}
          </p>
          {/* A view keeps the query only, not the page it was saved on (M1). */}
          <p className="text-xs text-ink-2">Opens in All issues.</p>
          <Button type="submit" size="sm" variant="outline" disabled={!valid} className="self-end">
            Save view
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}
