-- Allow exam marks to be entered with up to two decimal places (e.g. 74.25).
-- The API enforces the two-decimal limit; this only widens the stored type.
ALTER TABLE "ExamMark"
  ALTER COLUMN "marksObtained" SET DATA TYPE DOUBLE PRECISION;
