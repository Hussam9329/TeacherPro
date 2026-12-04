-- Additive: «روابط الكروبات» of the Telegram extractor, shared by all staff.
-- A new table only; no existing row or column changes.
CREATE TABLE IF NOT EXISTS "TelegramGroupLink" (
  "id" TEXT NOT NULL,
  "courseId" TEXT NOT NULL,
  "program" TEXT NOT NULL DEFAULT 'منهج كامل',
  "term" TEXT NOT NULL DEFAULT '',
  "studyType" TEXT NOT NULL DEFAULT 'مدمج',
  "baghdadRegion" TEXT NOT NULL DEFAULT '',
  "updatedById" TEXT,
  "updatedByName" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TelegramGroupLink_pkey" PRIMARY KEY ("id")
);
