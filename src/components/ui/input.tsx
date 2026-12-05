import * as React from "react"

import { cn } from "@/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      className={cn(
        "file:text-foreground placeholder:text-muted-foreground/65 selection:bg-primary selection:text-primary-foreground dark:bg-input/30 border-input flex h-11 w-full max-w-full min-w-0 rounded-xl border bg-background/70 px-3.5 py-2 text-base shadow-xs backdrop-blur transition-[color,box-shadow,border-color,background-color] outline-none file:inline-flex file:h-7 file:max-w-full file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        "focus-visible:border-tp-soft focus-visible:ring-2 focus-visible:ring-tp-soft/35",
        "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
        className
      )}
      {...props}
    />
  )
}

export { Input }
