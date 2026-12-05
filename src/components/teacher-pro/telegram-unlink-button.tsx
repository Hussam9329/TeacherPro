"use client";

import { useState, type ReactNode } from "react";
import { Unlink } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useTeacherStore } from "@/lib/teacher-store";
import { studentApi } from "@/lib/api";
import { emitTeacherProDataChanged } from "@/lib/teacherpro-sync";
import { toast } from "@/lib/user-toast";
import type { RowAction } from "./row-actions-menu";
import { getStudentRegistryCapabilities } from "./student-registry-helpers";

/**
 * «إلغاء ربط التليگرام»: frees the student from the Telegram account the exam
 * bot knows them by, so they can link again. It is an item in the card's «⋯»
 * menu (red, after the line) that opens its own confirmation. Only the admin,
 * the supervisors and a role granted «إلغاء ربط تليگرام» get it, and only for a
 * linked student. The server refuses while the student has an exam open in the bot.
 */
export function useTelegramUnlinkAction(
  student: { id: string; name: string; code?: string | null; telegram?: string | null },
  /** The card clears its own copy of the link here; a local change never refreshes it on its own. */
  onUnlinked?: () => void,
): { action: RowAction | null; dialog: ReactNode } {
  const currentUser = useTeacherStore((state) => state.currentUser);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const telegram = String(student.telegram || "").trim();

  if (!getStudentRegistryCapabilities(currentUser()).canUnlinkTelegram || !telegram) {
    return { action: null, dialog: null };
  }

  const unlink = async () => {
    setError("");
    const response = await studentApi.unlinkTelegram(student.id, telegram);
    const message = (response.data as { message?: string } | null)?.message;
    if (!response.ok) {
      setError(response.error || "تعذر إلغاء ربط تليگرام حالياً.");
      return;
    }
    setConfirming(false);
    onUnlinked?.();
    emitTeacherProDataChanged({ reason: "إلغاء ربط تليگرام", scopes: response.syncScopes });
    toast.success(message || "تم إلغاء ربط تليگرام.");
  };

  return {
    action: {
      key: "telegram-unlink",
      label: "إلغاء ربط التليگرام",
      icon: <Unlink aria-hidden="true" />,
      danger: true,
      onSelect: () => {
        setError("");
        setConfirming(true);
      },
    },
    dialog: (
      <AlertDialog open={confirming} onOpenChange={(open) => { if (!open) setConfirming(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>إلغاء ربط التليگرام</AlertDialogTitle>
            <AlertDialogDescription>
              متأكد تريد تلغي ربط التليگرام للطالب {student.name}{student.code ? ` (${student.code})` : ""}؟ راح يحتاج يرسل رقمه للبوت حتى يربط من جديد.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="rounded-xl border border-danger-line bg-danger-soft px-3 py-2 text-xs font-bold text-danger">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>رجوع</AlertDialogCancel>
            <AlertDialogAction onClick={() => unlink()} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              نعم، ألغِ الربط
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  };
}
