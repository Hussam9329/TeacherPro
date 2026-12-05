import {
  BarChart3,
  BookMarked,
  BookOpen,
  ClipboardList,
  FileCheck,
  FileText,
  LayoutDashboard,
  PenTool,
  PhoneCall,
  ScrollText,
  Shield,
  ShieldAlert,
  Target,
  UserPlus,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import type { SectionId } from "@/lib/teacher-store";

/**
 * Each page's icon, as the sidebar shows it. Pages that point at a section
 * (the logs list, …) take its icon from here so the two never differ.
 */
export const SECTION_ICONS = {
  dashboard: LayoutDashboard,
  courses: BookOpen,
  chapters: BookMarked,
  "student-register": UserPlus,
  "student-registry": ClipboardList,
  "student-bulk-import": UsersRound,
  "dismissed-management": ShieldAlert,
  "exam-new": FileText,
  "grade-entry": PenTool,
  "exam-records": FileCheck,
  "grade-records": BarChart3,
  opportunities: Target,
  "follow-up-calls": PhoneCall,
  accounts: Shield,
  logs: ScrollText,
} satisfies Partial<Record<SectionId, LucideIcon>>;
