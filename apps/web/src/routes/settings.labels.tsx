// `/w/:slug/settings/labels`: the workspace's labels as legend entries (swatch, name, how many issues
// carry it). Owners and admins open one to rename it or change its colour (a `LABEL_COLORS` key), one
// `label.update`. Labels are created where they are used: an issue's label picker offers "Create label".
import { can, LABEL_COLORS, labelNameKey, type Label, type LabelColor } from "@filigree/domain";
import { ChevronDown } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { activeLabels } from "@/components/issues/pickers";
import { Field, ProjectColorPicker } from "@/components/shell/project-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { SettingsSection } from "./settings";

export const LabelsPage = observer(function LabelsPage() {
  const { store, user } = useWorkspace();
  const heading = useId();
  const [open, setOpen] = useState<string | null>(null);
  const role = store.members.get(user.id)?.role;
  const manages = role !== undefined && can(role, "project.manage");
  const labels = activeLabels(store);
  const uses = new Map<string, number>();
  for (const ids of store.labelIds.values()) for (const id of ids) uses.set(id, (uses.get(id) ?? 0) + 1);

  return (
    <SettingsSection
      labelledBy={heading}
      title="Labels"
      description={
        manages
          ? "Open a label to rename it or change its colour. New labels are created from an issue's label picker."
          : "The workspace's labels. Owners and admins rename them and change their colours."
      }
    >
      {labels.length === 0 ? (
        <p className="text-sm text-ink-2">No labels yet. Create one from an issue's label picker.</p>
      ) : (
        <ul className="flex flex-col border-y">
          {labels.map((l) => {
            const expanded = open === l.id;
            const panel = `${heading}-${l.id}`;
            const n = uses.get(l.id) ?? 0;
            const summary = (
              <>
                <span aria-hidden className="size-2.5 shrink-0 rounded-[1px]" style={{ background: swatchColor(l.color) }} />
                <span className="min-w-0 flex-1 truncate font-semibold">{l.name}</span>
                <span className="text-xs text-ink-2 tabular-nums">{n === 1 ? "1 issue" : `${n} issues`}</span>
              </>
            );
            return (
              <li key={l.id} className="border-b last:border-b-0">
                {manages ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={panel}
                    onClick={() => setOpen(expanded ? null : l.id)}
                    className="flex h-row w-full items-center gap-3 px-2 text-left text-sm outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-expanded:bg-selected pointer-coarse:h-touch"
                  >
                    {summary}
                    <ChevronDown aria-hidden className={cn("size-4 text-ink-2 transition-transform", expanded && "rotate-180")} />
                  </button>
                ) : (
                  <div className="flex h-row items-center gap-3 px-2 text-sm pointer-coarse:h-touch">{summary}</div>
                )}
                {expanded && (
                  <div id={panel} className="border-t bg-group px-4 py-5">
                    <LabelForm key={l.id} label={l} onDone={() => setOpen(null)} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SettingsSection>
  );
});

const LabelForm = observer(function LabelForm({ label, onDone }: { label: Label; onDone: () => void }) {
  const { store, client } = useWorkspace();
  const [name, setName] = useState(label.name);
  const [color, setColor] = useState<LabelColor>(label.color);
  const [error, setError] = useState<string | undefined>(undefined);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") return setError("Name the label.");
    // Names are unique whatever their case or accents' encoding (labelNameKey); the server checks too.
    const taken = [...store.labels.values()].some((l) => l.id !== label.id && labelNameKey(l.name) === labelNameKey(trimmed));
    if (taken) return setError(`There is already a label called ${trimmed}.`);
    const patch: { name?: string; color?: LabelColor } = {};
    if (trimmed !== label.name) patch.name = trimmed;
    if (color !== label.color) patch.color = color;
    if (Object.keys(patch).length > 0) {
      try {
        client.mutate([{ kind: "label.update", labelId: label.id, patch }]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    onDone();
  };

  return (
    <form onSubmit={save} noValidate className="flex flex-col gap-5">
      <Field label="Name" error={error}>
        {(props) => (
          <Input
            {...props}
            value={name}
            maxLength={50}
            onChange={(e) => {
              setName(e.target.value);
              setError(undefined);
            }}
          />
        )}
      </Field>
      <ProjectColorPicker value={color} onChange={setColor} keys={LABEL_COLORS} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit">Save label</Button>
      </div>
    </form>
  );
});
