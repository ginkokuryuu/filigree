// `/w/:slug/settings/profile` (Task 2.3): the signed-in user's picture. Any member can open it. An upload
// goes through the Worker (`uploadAvatar`); `fetch` reports no progress, so the control itself shows an
// indeterminate state while it runs, never a navigation spinner. A workspace keeps the copy of the picture
// made when the user joined it: one joined after a first upload shows the current upload (its URL always
// serves the latest), one joined before keeps the provider's picture, and the page says so. Without file storage on the deployment (`features.attachments` false) there is no upload control.
import { observer } from "mobx-react-lite";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { toast } from "sonner";
import { AVATAR_TYPES } from "@filigree/domain";
import { MemberAvatar } from "@/components/member-avatar";
import { Button } from "@/components/ui/button";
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
