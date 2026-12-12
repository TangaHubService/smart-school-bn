-- Exam totals and weights can now have up to two decimal places (e.g. 50.5).
-- The API enforces the two-decimal limit; this only widens the stored type.
ALTER TABLE "Exam"
  ALTER COLUMN "totalMarks" SET DATA TYPE DOUBLE PRECISION,
  ALTER COLUMN "weight" SET DATA TYPE DOUBLE PRECISION;
