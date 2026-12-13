// `/w/:slug/settings/profile` (Task 2.3): the signed-in user's picture. Any member can open it. An upload
// goes through the Worker (`uploadAvatar`); `fetch` reports no progress, so the control itself shows an
// indeterminate state while it runs, never a navigation spinner. A workspace keeps the copy of the picture
// made when the user joined it: one joined after a first upload shows the current upload (its URL always
// serves the latest), one joined before keeps the provider's picture, and the page says so. Without file
// storage on the deployment (`features.attachments` false) there is no upload control.
//
// Keyboard shortcuts (Task 2.7): a switch that turns single-key shortcuts off for this user on this device
// (WCAG 2.1.4), shown whether or not file storage is on.
import { observer } from "mobx-react-lite";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { toast } from "sonner";
import { AVATAR_TYPES } from "@filigree/domain";
import { MemberAvatar } from "@/components/member-avatar";
import { isApple, setSingleKeyShortcuts, singleKeyShortcutsOn } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { attachmentsOn, displayName, me } from "@/lib/session";
import { cn } from "@/lib/utils";
import { uploadAvatar } from "@/lib/upload";
import { loadMe, useWorkspace } from "@/lib/workspace-runtime";
import { SettingsSection } from "./settings";

const UPLOADED = "/api/avatars/";

export const ProfilePage = observer(function ProfilePage() {
  const { user: opened } = useWorkspace();
  const state = me();
  const user = typeof state === "object" && state !== null && state.user.id === opened.id ? state.user : opened;
  return (
    <div className="flex flex-col gap-10">
      <PictureSection name={displayName(user)} email={user.email} image={user.image} providerImage={user.providerImage ?? null} />
      <ShortcutsSection />
    </div>
  );
});

function PictureSection({ name, email, image, providerImage }: { name: string; email: string; image: string | null; providerImage: string | null }) {
  const heading = useId();
  const hint = useId();
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = attachmentsOn();
  const uploaded = image?.startsWith(UPLOADED) === true;

  // Leaving the page cancels an upload in flight.
  useEffect(() => () => upload.current?.abort(), []);

  const choose = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file === undefined) return;
    setError(null);
    setBusy(true);
    const controller = new AbortController();
    upload.current = controller;
    const result = await uploadAvatar(file, controller.signal);
    if (controller.signal.aborted) return;
    if (result.ok) {
      // The new URL comes with the next `/api/me`, which the sidebar reads too.
      await loadMe(true);
      toast.success("Your picture is updated.");
    } else if (result.message !== null) {
      setError(result.message);
    }
    setBusy(false);
  };

  return (
    <SettingsSection
      title="Picture"
      labelledBy={heading}
      description={
        on
          ? "Shown beside your name on issues, comments and the member list."
          : "This Filigree has no file storage, so your picture comes from your Google or GitHub account."
      }
    >
      <div className="flex items-center gap-4" aria-busy={busy}>
        <MemberAvatar
          name={name}
          image={image}
          fallbackImage={providerImage}
          size="default"
          className={cn("size-16 transition-opacity [&_[data-slot=avatar-fallback]]:text-2xl", busy && "opacity-60")}
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-[0.9375rem] font-semibold">{name}</span>
          <span className="truncate text-sm text-ink-2">{email}</span>
        </div>
      </div>
      {on && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" disabled={busy} aria-describedby={hint} onClick={() => input.current?.click()}>
              {busy ? "Uploading…" : uploaded ? "Replace picture" : "Upload a picture"}
            </Button>
            {busy && <UploadingBar />}
            <input
              ref={input}
              type="file"
              accept={AVATAR_TYPES.join(",")}
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              onChange={(e) => void choose(e)}
            />
          </div>
          <p id={hint} className="text-sm text-ink-2">
            PNG, JPEG, GIF or WebP, up to 10 MB. Workspaces you joined before your first upload keep showing your Google or GitHub picture.
          </p>
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </SettingsSection>
  );
}

/** The single-key shortcut switch: on by default, kept for this user in this browser. */
const ShortcutsSection = observer(function ShortcutsSection() {
  const heading = useId();
  const label = useId();
  const hint = useId();
  const on = singleKeyShortcutsOn();
  const mod = isApple() ? "⌘" : "Ctrl";
  return (
    <SettingsSection title="Keyboard shortcuts" labelledBy={heading}>
      <div className="flex items-start justify-between gap-6">
        <div className="flex min-w-0 flex-col gap-1">
          <span id={label} className="text-sm font-semibold">
            Single-key shortcuts
          </span>
          <p id={hint} className="text-sm text-ink-2">
            Keys such as C for a new issue and J and K to move act whenever you're not typing in a field. Turn them off if you use
            speech input or press them by accident; {mod} K, Enter, Esc and the Alt keys keep working. This browser remembers it for you.
          </p>
        </div>
        <Switch
          checked={on}
          onCheckedChange={(next) => setSingleKeyShortcuts(next)}
          aria-labelledby={label}
          aria-describedby={hint}
          className="mt-0.5"
        />
      </div>
    </SettingsSection>
  );
});

/** An indeterminate bar beside the button while the upload runs (`fetch` reports no progress). */
function UploadingBar() {
  return (
    <span role="status" className="flex items-center gap-2 text-sm text-ink-2">
      <span aria-hidden className="relative h-0.5 w-16 overflow-hidden rounded-[1px] bg-border">
        <span className="absolute inset-y-0 left-0 w-1/3 bg-water motion-safe:animate-[upload-sweep_1.1s_cubic-bezier(0.22,1,0.36,1)_infinite]" />
      </span>
      <span className="sr-only">Uploading your picture</span>
    </span>
  );
}
