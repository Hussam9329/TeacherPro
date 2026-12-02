import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Loads the real TypeScript helper modules without introducing another test
 * runner dependency. Type-only imports are removed by TypeScript, while the
 * database and Next response objects are replaced because these tests exercise
 * pure predicates only and must never connect to production data.
 */
function createTypeScriptModuleLoader() {
  const cache = new Map();
  const mocks = new Map([
    ["@/lib/db", { db: {} }],
    ["next/server", { NextResponse: { json: () => ({}) } }],
  ]);

  function resolveSource(specifier, parentFile) {
    const unresolved = specifier.startsWith("@/")
      ? path.join(root, "src", specifier.slice(2))
      : specifier.startsWith(".")
        ? path.resolve(path.dirname(parentFile), specifier)
        : null;
    if (!unresolved) return null;

    const candidates = [
      unresolved,
      `${unresolved}.ts`,
      `${unresolved}.tsx`,
      path.join(unresolved, "index.ts"),
      path.join(unresolved, "index.tsx"),
    ];
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
  }

  function load(file) {
    const absoluteFile = path.resolve(file);
    if (cache.has(absoluteFile)) return cache.get(absoluteFile).exports;

    const moduleRecord = { exports: {} };
    cache.set(absoluteFile, moduleRecord);
    const source = fs.readFileSync(absoluteFile, "utf8");
    const compiled = ts.transpileModule(source, {
      fileName: absoluteFile,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        moduleResolution: ts.ModuleResolutionKind.Node10,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;

    const localRequire = (specifier) => {
      if (mocks.has(specifier)) return mocks.get(specifier);
      const resolved = resolveSource(specifier, absoluteFile);
      return resolved ? load(resolved) : require(specifier);
    };
    const execute = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      compiled,
    );
    execute(
      moduleRecord.exports,
      localRequire,
      moduleRecord,
      absoluteFile,
      path.dirname(absoluteFile),
    );
    return moduleRecord.exports;
  }

  return (relativeFile) => load(path.join(root, relativeFile));
}

const loadTypeScriptModule = createTypeScriptModuleLoader();
const listFilters = loadTypeScriptModule("src/lib/student-list-filters.ts");
const registryFilters = loadTypeScriptModule(
  "src/lib/student-registry-filters-server.ts",
);
const registryIssues = loadTypeScriptModule(
  "src/lib/student-registry-issue-server.ts",
);
const opportunitySnapshots = loadTypeScriptModule(
  "src/lib/student-opportunity-snapshot-server.ts",
);
const registryViewHelpers = loadTypeScriptModule(
  "src/components/teacher-pro/student-registry-helpers.ts",
);
const studentExportPagination = loadTypeScriptModule(
  "src/lib/student-export-pagination.ts",
);
const xlsxExport = loadTypeScriptModule("src/lib/xlsx-export.ts");
const formatHelpers = loadTypeScriptModule("src/lib/format.ts");
const studentUtils = loadTypeScriptModule("src/lib/student-utils.ts");

function text(value, insensitive) {
  const result = String(value ?? "");
  return insensitive ? result.toLocaleLowerCase("ar-IQ") : result;
}

function scalarMatches(value, condition) {
  if (
    condition === null ||
    typeof condition !== "object" ||
    Array.isArray(condition)
  ) {
    return value === condition;
  }

  const insensitive = condition.mode === "insensitive";
  const actual = text(value, insensitive);
  if (Object.hasOwn(condition, "equals")) {
    const expected = condition.equals;
    return expected === null
      ? value === null || value === undefined
      : actual === text(expected, insensitive);
  }
  if (Object.hasOwn(condition, "contains")) {
    return actual.includes(text(condition.contains, insensitive));
  }
  if (Object.hasOwn(condition, "startsWith")) {
    return actual.startsWith(text(condition.startsWith, insensitive));
  }
  if (Object.hasOwn(condition, "endsWith")) {
    return actual.endsWith(text(condition.endsWith, insensitive));
  }
  if (Object.hasOwn(condition, "in")) {
    return condition.in.some(
      (candidate) => actual === text(candidate, insensitive),
    );
  }
  if (Object.hasOwn(condition, "notIn")) {
    return !condition.notIn.some(
      (candidate) => actual === text(candidate, insensitive),
    );
  }
  if (Object.hasOwn(condition, "not")) {
    return !scalarMatches(value, condition.not);
  }
  if (Object.hasOwn(condition, "gt") && !(Number(value) > condition.gt)) {
    return false;
  }
  if (Object.hasOwn(condition, "gte") && !(Number(value) >= condition.gte)) {
    return false;
  }
  if (Object.hasOwn(condition, "lt") && !(Number(value) < condition.lt)) {
    return false;
  }
  if (Object.hasOwn(condition, "lte") && !(Number(value) <= condition.lte)) {
    return false;
  }
  return true;
}

function relationMatches(value, condition) {
  if (Array.isArray(value)) {
    if (condition.none && value.some((item) => matchesWhere(item, condition.none))) {
      return false;
    }
    if (condition.some && !value.some((item) => matchesWhere(item, condition.some))) {
      return false;
    }
    if (condition.every && !value.every((item) => matchesWhere(item, condition.every))) {
      return false;
    }
    return true;
  }
  return matchesWhere(value || {}, condition);
}

/** Minimal evaluator for the Prisma predicates emitted by registry helpers. */
function matchesWhere(row, where) {
  if (!where || Object.keys(where).length === 0) return true;
  if (where.AND) {
    const parts = Array.isArray(where.AND) ? where.AND : [where.AND];
    if (!parts.every((part) => matchesWhere(row, part))) return false;
  }
  if (where.OR) {
    const parts = Array.isArray(where.OR) ? where.OR : [where.OR];
    if (!parts.some((part) => matchesWhere(row, part))) return false;
  }
  if (where.NOT) {
    const parts = Array.isArray(where.NOT) ? where.NOT : [where.NOT];
    if (parts.some((part) => matchesWhere(row, part))) return false;
  }

  for (const [field, condition] of Object.entries(where)) {
    if (field === "AND" || field === "OR" || field === "NOT") continue;
    const value = row[field];
    const isRelation =
      condition &&
      typeof condition === "object" &&
      !Array.isArray(condition) &&
      (Object.hasOwn(condition, "none") ||
        Object.hasOwn(condition, "some") ||
        Object.hasOwn(condition, "every") ||
        (value && typeof value === "object"));
    if (
      !(isRelation
        ? relationMatches(value, condition)
        : scalarMatches(value, condition))
    ) {
      return false;
    }
  }
  return true;
}

function matchingIds(rows, where) {
  return rows.filter((row) => matchesWhere(row, where)).map((row) => row.id);
}

const locationRows = [
  {
    id: "baghdad-general",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "عموم بغداد",
  },
  {
    id: "baghdad-mansour",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "المنصور",
  },
  {
    id: "baghdad-banks",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "البنوك",
  },
  {
    id: "nasiriyah-legacy",
    locationScope: "محافظات",
    mainSite: "ذي قار",
    subSite: "ذي قار",
  },
  {
    id: "online-legacy",
    locationScope: "الكتروني",
    mainSite: "الكتروني",
    subSite: "",
  },
  {
    id: "basra",
    locationScope: "محافظات",
    mainSite: "البصرة",
    subSite: "البصرة",
  },
];

test("location aliases and display values are canonical", () => {
  assert.equal(listFilters.normalizeStudentFilterLocation("ذي قار"), "الناصرية");
  assert.equal(listFilters.normalizeStudentFilterLocation("الناصريه"), "الناصرية");
  assert.equal(listFilters.normalizeStudentFilterLocation("الكتروني"), "أونلاين");
  assert.deepEqual(
    listFilters.getStudentFilterLocationAliases("الناصرية"),
    ["الناصرية", "الناصريه", "ذي قار"],
  );
  assert.equal(
    listFilters.getStudentLocationFilterValue(locationRows[1]),
    "المنصور",
  );
  assert.equal(
    listFilters.getStudentLocationFilterValue(locationRows[0]),
    "بغداد",
  );
  assert.equal(
    listFilters.getStudentLocationFilterValue(locationRows[3]),
    "الناصرية",
  );

  const options = listFilters.getStudentLocationFilterOptions(locationRows);
  for (const option of [
    "بغداد",
    "المنصور",
    "البنوك",
    "الناصرية",
    "البصرة",
    "أونلاين",
  ]) {
    assert.ok(options.includes(option), `missing location option: ${option}`);
  }
});

test("client location matching and server predicates select identical rows", () => {
  for (const location of ["بغداد", "المنصور", "الناصرية", "أونلاين"]) {
    const localIds = locationRows
      .filter((row) =>
        listFilters.studentMatchesListFilters(row, { location }),
      )
      .map((row) => row.id);
    const serverWhere = registryFilters.buildStudentRegistryLocationWhere(location);
    assert.deepEqual(matchingIds(locationRows, serverWhere), localIds, location);
  }
  assert.deepEqual(
    matchingIds(
      locationRows,
      registryFilters.buildStudentRegistryLocationWhere("بغداد"),
    ),
    ["baghdad-general", "baghdad-mansour", "baghdad-banks"],
  );
});

const searchableStudents = [
  {
    id: "ali-name",
    name: "Ali Hassan",
    nameKey: "ali hassan",
    school: "Al-Nahrain",
    code: "ST-100",
    telegram: "different_user",
    telegramKey: "different_user",
    phone: "07701234567",
    phoneKey: "07701234567",
    parentPhone: "07801234567",
    status: "نشط",
    gender: "ذكر",
    courseId: "course-ready",
    courseProgram: "كورسات",
    courseTerm: "الكورس الأول",
    studyType: "حضوري",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "المنصور",
  },
  {
    id: "ali-telegram",
    name: "Zaid Kareem",
    nameKey: "zaid kareem",
    school: "Al-Amal",
    code: "ST-200",
    // The numeric Telegram id is not searched; the recovered username is.
    telegram: "5551234567",
    telegramKey: "5551234567",
    username: "ali_teacher",
    phone: "07709999999",
    phoneKey: "07709999999",
    parentPhone: "07809999999",
    status: "نشط",
    gender: "ذكر",
    courseId: "course-ready",
    courseProgram: "منهج كامل",
    courseTerm: null,
    studyType: "إلكتروني",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "البنوك",
  },
  {
    id: "archived-ali",
    name: "Ali Archived",
    nameKey: "ali archived",
    school: "Al-Amal",
    code: "ST-300",
    telegram: "archived_ali",
    telegramKey: "archived_ali",
    phone: "07708888888",
    phoneKey: "07708888888",
    parentPhone: "07808888888",
    status: "مؤرشف",
    gender: "ذكر",
    courseId: "course-ready",
    courseProgram: "كورسات",
    courseTerm: "الكورس الأول",
    studyType: "حضوري",
    locationScope: "بغداد",
    mainSite: "بغداد",
    subSite: "المنصور",
  },
];

test("latin names remain searchable and Telegram is found by the recovered username without @", () => {
  assert.deepEqual(
    matchingIds(
      searchableStudents,
      registryFilters.buildStudentRegistrySearchWhere("Ali"),
    ),
    ["ali-name", "ali-telegram", "archived-ali"],
  );
  assert.deepEqual(
    matchingIds(
      searchableStudents,
      registryFilters.buildStudentRegistrySearchWhere("@ali_teacher"),
    ),
    ["ali-telegram"],
  );
  assert.deepEqual(
    matchingIds(
      searchableStudents,
      registryFilters.buildStudentRegistrySearchWhere("5551234567"),
    ),
    [],
  );
  assert.deepEqual(
    matchingIds(
      searchableStudents,
      registryFilters.buildStudentRegistrySearchWhere("٠٧٧٠١٢٣٤٥٦٧"),
    ),
    ["ali-name"],
  );
  // A code typed in Arabic digits finds the same student as in English digits.
  assert.deepEqual(
    matchingIds(
      searchableStudents,
      registryFilters.buildStudentRegistrySearchWhere("ST-٢٠"),
    ),
    ["ali-telegram"],
  );
  // The code's number alone, in either digits, finds it too.
  for (const number of ["٣٠٠", "300"]) {
    assert.deepEqual(
      matchingIds(searchableStudents, registryFilters.buildStudentRegistrySearchWhere(number)),
      ["archived-ali"],
    );
  }
  assert.deepEqual(
    matchingIds(searchableStudents, registryFilters.buildStudentRegistrySearchWhere("30")),
    [],
    "a part of the number is not a code",
  );
});

test("combined registry filters reconcile to the same Prisma predicate", async () => {
  const where = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams({
      q: "Ali",
      gender: "ذكر",
      courseProgram: "كورسات",
      courseTerm: "الكورس الأول",
      studyType: "حضوري",
      location: "المنصور",
      includeArchived: "1",
    }),
  );
  assert.deepEqual(matchingIds(searchableStudents, where), [
    "ali-name",
    "archived-ali",
  ]);

  const defaultWhere = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams(),
  );
  assert.deepEqual(matchingIds(searchableStudents, defaultWhere), [
    "ali-name",
    "ali-telegram",
  ]);

  const allStatusesWhere = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams({ includeArchived: "1" }),
  );
  assert.deepEqual(matchingIds(searchableStudents, allStatusesWhere), [
    "ali-name",
    "ali-telegram",
    "archived-ali",
  ]);

  const archivedWhere = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams({ status: "مؤرشف", q: "Ali" }),
  );
  assert.deepEqual(matchingIds(searchableStudents, archivedWhere), [
    "archived-ali",
  ]);
});

test("full student export collects and verifies more than 2600 rows", async () => {
  const source = Array.from({ length: 2603 }, (_, index) => ({
    id: `student-${String(index + 1).padStart(5, "0")}`,
    name: `Student ${index + 1}`,
  }));
  const snapshotAt = "2026-08-09T10:00:00.000Z";
  const requestedCursors = [];

  const rows = await studentExportPagination.collectStudentExportPages(
    async ({ cursor, pageSize }) => {
      requestedCursors.push(cursor || "");
      const start = cursor
        ? source.findIndex((row) => row.id === cursor) + 1
        : 0;
      const students = source.slice(start, start + pageSize);
      const nextIndex = start + students.length;
      return {
        students,
        totalCount: source.length,
        hasMore: nextIndex < source.length,
        nextCursor:
          nextIndex < source.length ? students.at(-1)?.id || null : null,
        snapshotAt,
      };
    },
    { pageSize: 500 },
  );

  assert.equal(rows.length, 2603);
  assert.equal(new Set(rows.map((row) => row.id)).size, 2603);
  assert.equal(requestedCursors.length, 6);
  assert.equal(rows.at(-1).id, "student-02603");
});

test("student export refuses incomplete or duplicated page data", async () => {
  await assert.rejects(
    () =>
      studentExportPagination.collectStudentExportPages(async () => ({
        students: [{ id: "one" }],
        totalCount: 2,
        hasMore: false,
        nextCursor: null,
        snapshotAt: "2026-08-09T10:00:00.000Z",
      })),
    /لم يكتمل التصدير/,
  );

  let page = 0;
  await assert.rejects(
    () =>
      studentExportPagination.collectStudentExportPages(async () => {
        page += 1;
        return page === 1
          ? {
              students: [{ id: "duplicate" }],
              totalCount: 2,
              hasMore: true,
              nextCursor: "duplicate",
              snapshotAt: "2026-08-09T10:00:00.000Z",
            }
          : {
              students: [{ id: "duplicate" }],
              totalCount: 2,
              hasMore: false,
              nextCursor: null,
              snapshotAt: "2026-08-09T10:00:00.000Z",
            };
      }),
    /مكرراً/,
  );
});

test("professional Excel export is a genuine styled XLSX workbook", () => {
  const bytes = xlsxExport.buildProfessionalXlsx(
    [{ id: 1, name: "طالب" }],
    [
      { label: "ت", value: (row) => row.id },
      { label: "الاسم", value: (row) => row.name },
    ],
    { title: "سجل الطلاب" },
  );
  assert.equal(String.fromCharCode(bytes[0], bytes[1]), "PK");
  assert.ok(bytes.length > 1000);
});

const activeLinks = [
  {
    courseId: "course-ready",
    chapter: { id: "chapter-ready", name: "Ready", opportunities: 3 },
  },
  {
    courseId: "course-zero",
    chapter: { id: "chapter-zero", name: "Zero", opportunities: 0 },
  },
  {
    courseId: "course-conflict",
    chapter: { id: "chapter-a", name: "A", opportunities: 3 },
  },
  {
    courseId: "course-conflict",
    chapter: { id: "chapter-b", name: "B", opportunities: 4 },
  },
];

const healthRows = [
  {
    id: "missing",
    courseId: "course-missing",
    opportunities: 0,
    baseOpportunities: 0,
    course: { chapters: [] },
  },
  {
    id: "zero-limit",
    courseId: "course-zero",
    opportunities: 0,
    baseOpportunities: 0,
    course: { chapters: [{ active: true, archived: false }] },
  },
  {
    id: "full",
    courseId: "course-ready",
    opportunities: 3,
    baseOpportunities: 3,
    course: { chapters: [{ active: true, archived: false }] },
  },
  {
    id: "over",
    courseId: "course-ready",
    opportunities: 4,
    baseOpportunities: 3,
    course: { chapters: [{ active: true, archived: false }] },
  },
  {
    id: "conflict",
    courseId: "course-conflict",
    opportunities: 2,
    baseOpportunities: 3,
    course: {
      chapters: [
        { active: true, archived: false },
        { active: true, archived: false },
      ],
    },
  },
];

test("chapter health categories are mutually exclusive", () => {
  const cases = [
    ["no-active-chapter", ["missing"]],
    ["zero-opportunity-limit", ["zero-limit"]],
    ["active-chapter-conflict", ["conflict"]],
    ["opportunity-full", ["full"]],
    ["opportunity-over-limit", ["over"]],
  ];
  for (const [issue, expected] of cases) {
    const where = registryIssues.buildStudentRegistryIssueWhereFromLinks(
      issue,
      activeLinks,
    );
    assert.deepEqual(matchingIds(healthRows, where), expected, issue);
  }
});

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

test("opportunity snapshot reconciliation is deterministic and non-mutating", () => {
  const students = deepFreeze(
    healthRows.map(({ id, courseId, opportunities, baseOpportunities }) => ({
      id,
      courseId,
      opportunities,
      baseOpportunities,
    })),
  );
  const links = deepFreeze(activeLinks.map((link) => ({ ...link })));
  const first = opportunitySnapshots.attachStudentOpportunitySnapshotsFromLinks(
    students,
    links,
  );
  const second = opportunitySnapshots.attachStudentOpportunitySnapshotsFromLinks(
    students,
    [...links].reverse(),
  );
  assert.deepEqual(second, first);

  const byId = Object.fromEntries(first.map((row) => [row.id, row]));
  assert.equal(byId.missing.opportunityHealth, "missing-active-chapter");
  assert.equal(byId["zero-limit"].opportunityHealth, "zero-limit");
  assert.equal(byId["zero-limit"].hasActiveChapter, false);
  assert.equal(byId.full.opportunityHealth, "ready");
  assert.equal(byId.full.isOpportunityFull, true);
  assert.equal(byId.full.isOpportunityOverLimit, false);
  assert.equal(byId.over.isOpportunityFull, false);
  assert.equal(byId.over.isOpportunityOverLimit, true);
  assert.equal(byId.conflict.opportunityHealth, "active-chapter-conflict");
  assert.equal(byId.conflict.activeChapterConflictCount, 2);
});

test("mutation reconciliation immediately removes stale filtered rows", () => {
  const original = deepFreeze([
    { id: "keep", name: "Keep" },
    { id: "changed", name: "Old" },
  ]);
  const removed = registryViewHelpers.reconcileRegistryRowsAfterMutation(
    original,
    { id: "changed", name: "Updated" },
    false,
  );
  assert.deepEqual(removed.rows.map((row) => row.id), ["keep"]);
  assert.equal(removed.totalDelta, -1);

  const retained = registryViewHelpers.reconcileRegistryRowsAfterMutation(
    original,
    { id: "changed", name: "Updated" },
    true,
  );
  assert.equal(retained.rows[1].name, "Updated");
  assert.equal(retained.totalDelta, 0);
  assert.equal(original[1].name, "Old");
});

test("an imported student with no Telegram ID opens an independent recovered username", () => {
  const student = deepFreeze({
    ...registryViewHelpers.emptyEditForm,
    id: "imported-student",
    name: "طالب مستورد",
    phone: "07701234567",
    parentPhone: "07801234567",
    telegram: null,
    telegramKey: null,
    username: "@recovered_۱۲٣",
    createdAt: "2026-09-27",
    mutationToken: "stored-row-token",
  });

  const form = registryViewHelpers.getStudentEditForm(student);

  assert.equal(form.telegram, "");
  assert.equal(form.username, "recovered_123");
  assert.equal(form.phone, "07701234567");
  assert.equal(form.parentPhone, "07801234567");
  assert.equal(student.telegram, null);
  assert.equal(student.telegramKey, null);
  assert.equal(student.username, "@recovered_۱۲٣");
  assert.equal(student.mutationToken, "stored-row-token");
});

test("nullable or absent student contacts become empty editable strings", () => {
  for (const missing of [null, undefined]) {
    const form = registryViewHelpers.getStudentEditForm({
      ...registryViewHelpers.emptyEditForm,
      name: "طالب قديم",
      phone: missing,
      parentPhone: missing,
      telegram: missing,
      username: missing,
      createdAt: "2026-09-27",
    });

    for (const field of ["phone", "parentPhone", "telegram", "username"]) {
      assert.equal(form[field], "", `${field} should have an empty input value`);
      assert.equal(form[field].trim(), "");
    }
    assert.equal(
      formatHelpers.getPhoneValidationError(form.phone, "رقم الطالب", true),
      "رقم الطالب مطلوب",
    );
    assert.equal(
      formatHelpers.getPhoneValidationError(form.parentPhone, "رقم ولي الأمر", true),
      "رقم ولي الأمر مطلوب",
    );
  }
});

test("contact sanitizers accept missing values and preserve Latin digit normalization", () => {
  for (const missing of [null, undefined, ""]) {
    assert.equal(formatHelpers.toLatinDigits(missing), "");
    assert.equal(formatHelpers.sanitizePhoneInput(missing), "");
    assert.equal(studentUtils.sanitizeTelegramInput(missing), "");
  }

  assert.equal(formatHelpers.toLatinDigits("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹"), "01234567890123456789");
  assert.equal(formatHelpers.sanitizePhoneInput("٠٧٧٠ ۱۲۳-٤٥٦٧"), "07701234567");
  assert.equal(formatHelpers.sanitizePhoneInput("۰۷۸۰ ١٢٣-۴۵۶۷"), "07801234567");
  assert.equal(studentUtils.sanitizeTelegramInput(" @student_١۲٣ "), "student_123");
});

test("an existing Telegram ID does not become the student's recovered username", () => {
  const form = registryViewHelpers.getStudentEditForm({
    ...registryViewHelpers.emptyEditForm,
    telegram: " @original_١۲٣ ",
    username: null,
    createdAt: "2026-09-27",
  });

  assert.equal(form.telegram, "original_123");
  assert.equal(form.username, "");
});

test("only the real admin receives full student identity management", () => {
  const admin = registryViewHelpers.getStudentRegistryCapabilities({
    username: "assistant",
    roleId: "role_admin",
    permissions: [],
  });
  const editor = registryViewHelpers.getStudentRegistryCapabilities({
    username: "editor",
    roleId: "role_editor",
    permissions: ["students.edit"],
  });

  assert.equal(admin.isAdmin, true);
  assert.equal(admin.canEditStudents, true);
  assert.equal(editor.isAdmin, false);
  assert.equal(editor.canEditStudents, true);
});

test("registry shows grace only while today is inside a managed period", () => {
  const student = {
    createdAt: "2026-08-01",
    gracePeriods: [{ id: "g1", startDate: "2026-08-01", endDate: "2026-08-12" }],
  };

  assert.equal(
    registryViewHelpers.formatStudentCurrentGrace(student, "2026-08-01"),
    "ضمن فترة السماح حتى 12 أغسطس 2026",
  );
  assert.equal(
    registryViewHelpers.formatStudentCurrentGrace(student, "2026-08-12"),
    "ضمن فترة السماح حتى 12 أغسطس 2026",
  );
  assert.equal(registryViewHelpers.formatStudentCurrentGrace(student, "2026-08-13"), "");
  assert.equal(registryViewHelpers.currentStudentGracePeriod(student, "2026-08-13"), null);
  // Registration alone never grants hidden grace days.
  assert.equal(
    registryViewHelpers.formatStudentCurrentGrace({ createdAt: "2026-08-01", gracePeriods: [] }, "2026-08-01"),
    "",
  );
});

const registration = loadTypeScriptModule("src/lib/student-registration-filter.ts");

test("registration date filter counts Baghdad days on createdAt, both ends included", async () => {
  // Baghdad is UTC+3: 2026-12-02 runs from 2026-12-01T21:00Z to 2026-12-02T21:00Z.
  const rows = [
    { id: "before", status: "نشط", createdAt: new Date("2026-12-01T20:59:59Z") },
    { id: "start", status: "نشط", createdAt: new Date("2026-12-01T21:00:00Z") },
    { id: "late", status: "نشط", createdAt: new Date("2026-12-02T20:59:59Z") },
    { id: "next", status: "نشط", createdAt: new Date("2026-12-02T21:00:00Z") },
  ];
  // The evaluator above reads an object value as a relation, so the server
  // predicate is checked against the instants as numbers.
  const instants = rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }));
  const oneDay = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams({ registeredFrom: "2026-12-02", registeredTo: "2026-12-02" }),
  );
  assert.deepEqual(matchingIds(instants, oneDay), ["start", "late"]);

  const fromOnly = await registryFilters.buildStudentRegistryWhere(
    new URLSearchParams({ registeredFrom: "2026-12-03" }),
  );
  assert.deepEqual(matchingIds(instants, fromOnly), ["next"]);

  // Reversed dates are read in order; invalid ones are ignored.
  assert.deepEqual(
    registration.registrationCreatedAtWhere("2026-12-03", "2026-12-02"),
    registration.registrationCreatedAtWhere("2026-12-02", "2026-12-03"),
  );
  assert.equal(registration.registrationCreatedAtWhere("2026-02-31", "x"), null);

  for (const row of rows) {
    const day = { from: "2026-12-02", to: "2026-12-02" };
    assert.equal(
      registration.studentRegisteredInRange(row.createdAt, day),
      ["start", "late"].includes(row.id),
      `offline copy agrees with the server for ${row.id}`,
    );
  }
});

test("registration presets turn into day ranges from Baghdad today", () => {
  const range = (preset, from = "", to = "") =>
    registration.registrationRange({ preset, from, to }, "2026-03-01");
  assert.deepEqual(range("today"), { from: "2026-03-01", to: "2026-03-01" });
  assert.deepEqual(range("yesterday"), { from: "2026-02-28", to: "2026-02-28" });
  assert.deepEqual(range("7d"), { from: "2026-02-23", to: "2026-03-01" });
  assert.deepEqual(range("30d"), { from: "2026-01-31", to: "2026-03-01" });
  assert.equal(range(""), null);
  assert.equal(range("custom"), null, "custom with no dates is no filter");
  assert.deepEqual(range("custom", "2026-02-10", "2026-02-01"), { from: "2026-02-01", to: "2026-02-10" });
  assert.deepEqual(range("custom", "2026-02-10"), { from: "2026-02-10", to: "" });

  assert.deepEqual(registration.readRegistrationFilter({ preset: "bogus" }), registration.EMPTY_REGISTRATION_FILTER);
  assert.deepEqual(
    registration.readRegistrationFilter({ preset: "today", from: "2026-01-01" }),
    { preset: "today", from: "", to: "" },
  );
  assert.equal(
    registration.registrationFilterLabel({ preset: "today", from: "", to: "" }, "2026-03-01"),
    "التسجيل: اليوم",
  );
});

test("registry list, counts and export all send the registration dates", () => {
  const page = fs.readFileSync(path.join(root, "src/components/teacher-pro/student-registry.tsx"), "utf8");
  const stats = fs.readFileSync(path.join(root, "src/app/api/students/stats/route.ts"), "utf8");
  const api = fs.readFileSync(path.join(root, "src/lib/api.ts"), "utf8");
  assert.equal((page.match(/registrationQuery\(\{ from: registeredFrom, to: registeredTo \}\)/g) || []).length, 2);
  assert.match(page, /params\.set\("registeredFrom", registeredFrom\)/);
  assert.match(page, /params\.set\("registeredTo", registeredTo\)/);
  assert.match(stats, /registrationCreatedAtWhere\(/);
  assert.equal((api.match(/registeredFrom: query\.registeredFrom/g) || []).length, 2);
});

const dismissedFilters = loadTypeScriptModule("src/lib/dismissed-student-filters-server.ts");

test("dismissal date filter keeps students with a dismissal event on those Baghdad days", () => {
  const on = registration.registrationCreatedAtWhere("2026-12-02", "2026-12-02");
  const where = dismissedFilters.dismissedHistoryWhere(on);
  const [logs, notes] = where.OR;
  assert.deepEqual(logs.opportunityLogs.some.AND[1], { date: on });
  assert.deepEqual(notes.studentNotes.some.AND[1], { date: on });
  // Without dates it is the plain history check used by the scope buttons.
  assert.equal(dismissedFilters.dismissedHistoryWhere().OR[0].opportunityLogs.some.AND, undefined);
  assert.equal(
    registration.registrationFilterLabel({ preset: "yesterday", from: "", to: "" }, "2026-12-03", "الفصل"),
    "الفصل: أمس",
  );
});
