"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus, Settings2, Trash2, Wand2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  extractStudents,
  rowsToText,
  type ExtractorLink,
  type ExtractorSettings,
} from "@/lib/telegram-extractor";
import { loadExtractorSettings, saveExtractorSettings } from "@/lib/telegram-extractor/storage";
import { telegramExtractorApi, type TelegramGroupLinksResponse } from "@/lib/api";
import { cleanGroupLinkId } from "@/lib/telegram-extractor/group-links";
import { toast } from "@/lib/user-toast";

type LinkDraft = ExtractorLink & {
  link: string;
  /** The saved link points at a course that no longer exists. */
  courseMissing?: boolean;
  /** «آخر تعديل» of a saved link. */
  updatedByName?: string;
  /** Kept only in this browser (from before the shared list). */
  localOnly?: boolean;
};
type SettingsDraft = {
  adminSender: string; status: string; chances: string; grace: string; aliases: string;
  /** Editable links: the shared list for «إدارة روابط الكروبات», this browser's for everyone else. */
  links: LinkDraft[];
  /** The shared list, read-only for staff without «إدارة روابط الكروبات». */
  serverLinks: LinkDraft[];
  canManage: boolean;
  revision: string;
};
type Extracted = { text: string; count: number; notes: string[] };

const emptyLink = (link: string, course = ""): LinkDraft => ({
  link, course, program: "منهج كامل", term: "", studyType: "مدمج", baghdadRegion: "",
});
const linkLabel = (link: string) => (link ? `t.me/+${link}` : "طلاب بدون رابط كروب");
const cleanLinkId = cleanGroupLinkId;
const NO_LINKS: TelegramGroupLinksResponse = { links: {}, rows: [], revision: "", canManage: false };
const toDraft = (row: TelegramGroupLinksResponse["rows"][number]): LinkDraft => ({
  link: row.link,
  course: row.course ?? "",
  program: row.program,
  term: row.term,
  studyType: row.studyType,
  baghdadRegion: row.baghdadRegion,
  courseMissing: !row.course,
  updatedByName: row.updatedByName,
});
const toPayload = ({ link, course, program, term, studyType, baghdadRegion }: LinkDraft) => ({
  link: cleanLinkId(link), course, program, term, studyType, baghdadRegion,
});

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="tp-modal__field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function LinkFields({
  draft,
  courseNames,
  onChange,
  locked = false,
}: {
  draft: LinkDraft;
  courseNames: string[];
  onChange: (next: LinkDraft) => void;
  locked?: boolean;
}) {
  const set = (patch: Partial<LinkDraft>) => onChange({ ...draft, ...patch });
  const names = draft.course && !courseNames.includes(draft.course) ? [draft.course, ...courseNames] : courseNames;
  return (
    <fieldset className="tp-tgx__link-fields" disabled={locked}>
      <Field label="اسم الدورة">
        <select
          className="tp-tgx__control"
          value={draft.course}
          aria-invalid={!draft.course || undefined}
          onChange={(event) => set({ course: event.target.value, courseMissing: false })}
        >
          <option value="">اختر الدورة</option>
          {names.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </Field>
      <Field label="نظام الاشتراك">
        <select className="tp-tgx__control" value={draft.program} onChange={(event) => set({ program: event.target.value, term: event.target.value === "كورسات" ? draft.term : "" })}>
          <option value="منهج كامل">منهج كامل</option>
          <option value="كورسات">كورسات</option>
        </select>
      </Field>
      <Field label="الكورس المطلوب">
        <select className="tp-tgx__control" value={draft.term} disabled={draft.program !== "كورسات"} onChange={(event) => set({ term: event.target.value })}>
          <option value="">—</option>
          <option value="الكورس الأول">الكورس الأول</option>
          <option value="الكورس الثاني">الكورس الثاني</option>
        </select>
      </Field>
      <Field label="نظام الدراسة">
        <select className="tp-tgx__control" value={draft.studyType} onChange={(event) => set({ studyType: event.target.value })}>
          <option value="مدمج">مدمج</option>
          <option value="إلكتروني">إلكتروني</option>
        </select>
      </Field>
      <Field label="الموقع الفرعي لطلاب بغداد">
        <input
          className="tp-tgx__control"
          value={draft.baghdadRegion}
          placeholder="مثال: بغداد - عموم بغداد (أو اتركه فارغاً)"
          onChange={(event) => set({ baghdadRegion: event.target.value })}
        />
      </Field>
    </fieldset>
  );
}

/** The check on every link: does it point at a course that exists now? */
function LinkCheck({ draft, courseNames }: { draft: LinkDraft; courseNames: string[] }) {
  const ok = Boolean(draft.course) && courseNames.includes(draft.course);
  const text = ok
    ? `✓ يدخل الطلاب على «${draft.course}»`
    : draft.courseMissing
      ? "✗ الدورة المربوطة بهذا الرابط انحذفت. اختر الدورة الصحيحة."
      : "✗ اختر الدورة.";
  return (
    <p className="tp-tgx__link-check" data-tone={ok ? "success" : "danger"} role={ok ? undefined : "alert"}>
      {text}
      {draft.localOnly ? " · محفوظ بهذا المتصفح بس" : draft.updatedByName ? ` · آخر تعديل: ${draft.updatedByName}` : ""}
    </p>
  );
}

/**
 * «استخراج من رسائل التليگرام» inside «إضافة طلاب جماعية»: registration chats
 * pasted into the bulk add box become its rows (as the desktop «مستخرج الطلاب»
 * wrote them), and the bulk add's own check shows every row. The window opens
 * only to set up a new group link (once) or for «الإعدادات».
 */
export function useTelegramExtractor({
  courseNames,
  onExtracted,
}: {
  /** Names of the courses a student can be registered in. */
  courseNames: string[];
  /** The box's new text: its rows already there, then the extracted students. */
  onExtracted: (result: Extracted) => void;
}) {
  const [view, setView] = useState<"links" | "settings" | null>(null);
  const [pendingLinks, setPendingLinks] = useState<LinkDraft[]>([]);
  const [settingsDraft, setSettingsDraft] = useState<SettingsDraft | null>(null);
  const waiting = useRef("");
  /** The shared list. It wins over this browser's links, which only add links it doesn't know. */
  const serverLinks = useRef<Promise<TelegramGroupLinksResponse> | null>(null);
  const loadServerLinks = () => {
    serverLinks.current = telegramExtractorApi.links().then((data) => data ?? NO_LINKS);
    return serverLinks.current;
  };

  useEffect(() => {
    void loadServerLinks();
  }, []);

  const server = async () => (await (serverLinks.current ?? loadServerLinks())) ?? NO_LINKS;

  const currentSettings = async (): Promise<ExtractorSettings> => {
    const local = loadExtractorSettings();
    const shared = await server();
    return { ...local, links: { ...local.links, ...shared.links } };
  };

  /** Saves the shared list; on success this browser's own copies of those links are dropped. */
  const saveShared = async (links: LinkDraft[], revision: string): Promise<boolean> => {
    const response = await telegramExtractorApi.saveLinks(links.map(toPayload), revision);
    if (!response.ok) {
      toast.error("ما انحفظت الروابط", { description: response.error });
      if (response.status === 409) void loadServerLinks();
      return false;
    }
    serverLinks.current = Promise.resolve((response.data as TelegramGroupLinksResponse | undefined) ?? NO_LINKS);
    const local = loadExtractorSettings();
    if (Object.keys(local.links).length) store({ ...local, links: {} });
    return true;
  };

  const store = (next: ExtractorSettings) => {
    if (!saveExtractorSettings(next)) toast.error("ما انحفظت الإعدادات بهذا المتصفح.");
  };

  /** Turns the Telegram messages in `text` into rows; lines that are rows already stay as they are. */
  const extract = async (text: string) => {
    const lines = text.split(/\r?\n/);
    const kept = lines.filter((line) => line.includes("\t"));
    const chat = lines.filter((line) => !line.includes("\t")).join("\n");
    const settings = await currentSettings();
    const result = extractStudents(chat, settings);
    if (result.unknownLinks.length) {
      // Asked once per new group link, then remembered.
      waiting.current = text;
      setPendingLinks(result.unknownLinks.map((link) => emptyLink(link)));
      setView("links");
      return;
    }
    if (!result.rows.length) {
      toast.warning("ما لكيت أي رسالة طالب", { description: "تأكد إن النص منسوخ ويا التاريخ واسم المرسل." });
      return;
    }
    onExtracted({
      text: [...kept, rowsToText(result.rows)].join("\n"),
      count: result.rows.length,
      notes: result.rows.filter((row) => row.note).map((row) => `${row.cells[0]}: ${row.note}`),
    });
  };

  const saveLinks = async () => {
    if (pendingLinks.some((draft) => !draft.course)) {
      toast.warning("اختر الدورة لكل رابط.");
      return;
    }
    const shared = await server();
    if (shared.canManage) {
      // Added to the shared list, for every employee. A link whose course was deleted is replaced.
      const pending = new Set(pendingLinks.map((draft) => draft.link));
      const kept = shared.rows.filter((row) => !pending.has(row.link)).map(toDraft);
      if (!(await saveShared([...kept, ...pendingLinks], shared.revision))) return;
    } else {
      const local = loadExtractorSettings();
      for (const { link, course, program, term, studyType, baghdadRegion } of pendingLinks) {
        local.links[link] = { course, program, term, studyType, baghdadRegion };
      }
      store(local);
    }
    setPendingLinks([]);
    setView(null);
    await extract(waiting.current);
  };

  const openSettings = async () => {
    // Fresh each time: another employee may have changed the list.
    const shared = await loadServerLinks();
    const local = loadExtractorSettings();
    const sharedIds = new Set(shared.rows.map((row) => row.link));
    const localDrafts = Object.entries(local.links)
      .filter(([link]) => !sharedIds.has(link))
      .map(([link, config]): LinkDraft => ({ link, ...config, localOnly: true }));
    const sharedDrafts = shared.rows.map(toDraft);
    setSettingsDraft({
      adminSender: local.adminSender,
      status: local.status,
      chances: local.chances,
      grace: local.grace,
      aliases: Object.entries(local.governorateAliases).map(([alias, name]) => `${alias} = ${name}`).join("\n"),
      // A manager edits the shared list; this browser's own links join it on save.
      links: shared.canManage ? [...sharedDrafts, ...localDrafts] : localDrafts,
      serverLinks: shared.canManage ? [] : sharedDrafts,
      canManage: shared.canManage,
      revision: shared.revision,
    });
    setView("settings");
  };

  const saveSettings = async () => {
    if (!settingsDraft) return;
    const links: ExtractorSettings["links"] = {};
    if (settingsDraft.canManage) {
      if (settingsDraft.links.some((draft) => !draft.course)) {
        toast.warning("كل رابط لازم تختار إله دورة موجودة.");
        return;
      }
      if (!(await saveShared(settingsDraft.links, settingsDraft.revision))) return;
    } else {
      const shared = await server();
      for (const { link, course, program, term, studyType, baghdadRegion } of settingsDraft.links) {
        const id = cleanLinkId(link);
        if (!course || id in shared.links) continue; // the shared list keeps those
        links[id] = { course, program, term, studyType, baghdadRegion };
      }
    }
    const aliases: Record<string, string> = {};
    for (const line of settingsDraft.aliases.split(/\r?\n/)) {
      const at = line.indexOf("=");
      if (at < 0) continue;
      const alias = line.slice(0, at).trim();
      const name = line.slice(at + 1).trim();
      if (alias && name) aliases[alias] = name;
    }
    store({
      ...loadExtractorSettings(),
      adminSender: settingsDraft.adminSender.trim(),
      status: settingsDraft.status.trim(),
      chances: settingsDraft.chances.trim(),
      grace: settingsDraft.grace.trim(),
      links,
      governorateAliases: aliases,
    });
    setView(null);
    toast.success("انحفظت إعدادات الاستخراج");
  };

  const editLink = (index: number, patch: Partial<LinkDraft>) => {
    if (!settingsDraft) return;
    setSettingsDraft({ ...settingsDraft, links: settingsDraft.links.map((item, at) => (at === index ? { ...item, ...patch } : item)) });
  };

  const dialog = (
    <Dialog open={view !== null} onOpenChange={(open) => !open && setView(null)}>
      <DialogContent className="tp-modal tp-tgx" dir="rtl">
        <div className="tp-modal__hero">
          <span className="tp-modal__hero-icon" aria-hidden="true">{view === "settings" ? <Settings2 /> : <Wand2 />}</span>
          <DialogHeader className="tp-modal__heading">
            <DialogTitle>{view === "settings" ? "إعدادات الاستخراج" : "رابط جديد"}</DialogTitle>
            <DialogDescription>
              {view === "settings"
                ? "الإعدادات الي تنكتب لكل طالب ينستخرج من رسائل التليگرام."
                : "لكيت روابط كروبات جديدة. حدد إعداد كل رابط مرة وحدة، وراح ينحفظ."}
            </DialogDescription>
          </DialogHeader>
        </div>

        {view === "links" ? (
          <>
            <div className="tp-modal__body">
              {pendingLinks.map((draft, index) => (
                <div key={draft.link || "none"} className="tp-modal__panel tp-tgx__link">
                  <p className="tp-tgx__link-id" dir="ltr">{linkLabel(draft.link)}</p>
                  <LinkFields
                    draft={draft}
                    courseNames={courseNames}
                    onChange={(next) => setPendingLinks((current) => current.map((item, at) => (at === index ? next : item)))}
                  />
                </div>
              ))}
            </div>
            <div className="tp-tgx__footer">
              <Button type="button" variant="outline" onClick={() => setView(null)}>إلغاء</Button>
              <Button type="button" onClick={() => void saveLinks()}>حفظ ومتابعة</Button>
            </div>
          </>
        ) : view === "settings" && settingsDraft ? (
          <>
            <div className="tp-modal__body">
              <section className="tp-modal__section" aria-label="عام">
                <div className="tp-tgx__general">
                  <Field label="اسم حساب الإدارة بالتليگرام">
                    <input className="tp-tgx__control" value={settingsDraft.adminSender} onChange={(event) => setSettingsDraft({ ...settingsDraft, adminSender: event.target.value })} />
                  </Field>
                  <Field label="الحالة">
                    <select className="tp-tgx__control" value={settingsDraft.status} onChange={(event) => setSettingsDraft({ ...settingsDraft, status: event.target.value })}>
                      <option value="نشط">نشط</option>
                      <option value="مفصول">مفصول</option>
                    </select>
                  </Field>
                  <Field label="الفرص">
                    <input className="tp-tgx__control" dir="ltr" inputMode="numeric" value={settingsDraft.chances} onChange={(event) => setSettingsDraft({ ...settingsDraft, chances: event.target.value })} />
                  </Field>
                  <Field label="السماح">
                    <input className="tp-tgx__control" value={settingsDraft.grace} onChange={(event) => setSettingsDraft({ ...settingsDraft, grace: event.target.value })} />
                  </Field>
                </div>
              </section>
              <section className="tp-modal__section" aria-labelledby="tgx-settings-links">
                <div className="tp-modal__toolbar">
                  <h3 id="tgx-settings-links" className="tp-modal__title">الروابط</h3>
                  <Button type="button" size="sm" variant="outline" onClick={() => setSettingsDraft({ ...settingsDraft, links: [...settingsDraft.links, emptyLink("")] })}>
                    <Plus className="size-4" />إضافة رابط
                  </Button>
                </div>
                <p className="tp-modal__muted">
                  {settingsDraft.canManage
                    ? "قائمة وحدة لكل الموظفين. كل رابط لازم يأشر على دورة موجودة."
                    : "الروابط المشتركة تتعدل من عند صاحب صلاحية «إدارة روابط الكروبات». الي تضيفها هنا تنحفظ بهذا المتصفح بس."}
                </p>
                {settingsDraft.serverLinks.map((draft) => (
                  <div key={draft.link} className="tp-modal__panel tp-tgx__link">
                    <p className="tp-tgx__link-id" dir="ltr">{linkLabel(draft.link)}</p>
                    <LinkCheck draft={draft} courseNames={courseNames} />
                    <LinkFields draft={draft} courseNames={courseNames} onChange={() => undefined} locked />
                  </div>
                ))}
                {settingsDraft.links.map((draft, index) => (
                  <div key={index} className="tp-modal__panel tp-tgx__link">
                    <div className="tp-tgx__link-head">
                      <Field label="الرابط">
                        <input className="tp-tgx__control" dir="ltr" value={draft.link} placeholder="رمز رابط الكروب" onChange={(event) => editLink(index, { link: event.target.value })} />
                      </Field>
                      <Button type="button" size="sm" variant="ghost" aria-label="حذف الرابط" onClick={() => setSettingsDraft({ ...settingsDraft, links: settingsDraft.links.filter((_, at) => at !== index) })}>
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                    <LinkCheck draft={draft} courseNames={courseNames} />
                    <LinkFields draft={draft} courseNames={courseNames} onChange={(next) => editLink(index, next)} />
                  </div>
                ))}
              </section>
              <section className="tp-modal__section" aria-labelledby="tgx-settings-gov">
                <h3 id="tgx-settings-gov" className="tp-modal__title">المحافظات</h3>
                <p className="tp-modal__muted">كل سطر: الكتابة = الاسم المتفق عليه. مثال: ذي قار = الناصرية</p>
                <textarea
                  className="tp-tgx__control tp-tgx__aliases"
                  aria-label="أسماء المحافظات البديلة"
                  value={settingsDraft.aliases}
                  onChange={(event) => setSettingsDraft({ ...settingsDraft, aliases: event.target.value })}
                />
              </section>
            </div>
            <div className="tp-tgx__footer">
              <Button type="button" variant="outline" onClick={() => setView(null)}>إلغاء</Button>
              <Button type="button" onClick={() => void saveSettings()}>حفظ</Button>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );

  return { extract, openSettings: () => void openSettings(), dialog };
}
