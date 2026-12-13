"use client"

import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

// Toasts are floating overlays: field ground, hairline border, 3px radius, the overlay shadow, the
// app's face. Errors (rejected changes) carry the urgent colour on their icon only; the text stays ink.
const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      // Light and dark follow prefers-color-scheme, so no theme provider.
      theme="system"
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4 text-wood" />,
        info: <InfoIcon className="size-4 text-ink-2" />,
        warning: <TriangleAlertIcon className="size-4 text-ochre" />,
        error: <OctagonXIcon className="size-4 text-urgent" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
          fontFamily: "var(--font-sans)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast !shadow-overlay !text-sm",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
