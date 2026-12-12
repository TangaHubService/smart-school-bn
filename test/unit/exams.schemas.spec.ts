import {
  bulkExamMarksSchema,
  createExamSchema,
  marksGridSaveSchema,
  updateExamSchema,
} from '../../src/modules/exams/exams.schemas';

const uuid = '00000000-0000-4000-8000-000000000000';

describe('exam mark schemas: two decimal places', () => {
  it('accepts marks with up to two decimals', () => {
    expect(
      bulkExamMarksSchema.safeParse({
        entries: [{ studentId: uuid, marksObtained: 74.25 }],
      }).success
    ).toBe(true);

    expect(
      marksGridSaveSchema.safeParse({
        termId: uuid,
        classRoomId: uuid,
        entries: [{ studentId: uuid, subjectId: uuid, testMarks: 0.29, examMarks: 88.5 }],
      }).success
    ).toBe(true);
  });

  it('rejects marks with more than two decimals', () => {
    const bulk = bulkExamMarksSchema.safeParse({
      entries: [{ studentId: uuid, marksObtained: 74.255 }],
    });
    const grid = marksGridSaveSchema.safeParse({
      termId: uuid,
      classRoomId: uuid,
      entries: [{ studentId: uuid, subjectId: uuid, testMarks: 1.234 }],
    });

    expect(bulk.success).toBe(false);
    expect(grid.success).toBe(false);
  });

  it('still rejects out-of-range marks', () => {
    expect(
      bulkExamMarksSchema.safeParse({
        entries: [{ studentId: uuid, marksObtained: -1 }],
      }).success
    ).toBe(false);
    expect(
      bulkExamMarksSchema.safeParse({
        entries: [{ studentId: uuid, marksObtained: 500.01 }],
      }).success
    ).toBe(false);
  });

  it('accepts exam totals and weights with up to two decimals', () => {
    const base = {
      termId: uuid,
      classRoomId: uuid,
      subjectId: uuid,
      name: 'Mid-term maths',
    };

    expect(createExamSchema.safeParse({ ...base, totalMarks: 50.5, weight: 40.25 }).success).toBe(
      true
    );
    expect(updateExamSchema.safeParse({ totalMarks: 99.99, weight: 12.5 }).success).toBe(true);
  });

  it('rejects exam totals and weights with more than two decimals or out of range', () => {
    const base = {
      termId: uuid,
      classRoomId: uuid,
      subjectId: uuid,
      name: 'Mid-term maths',
    };

    expect(createExamSchema.safeParse({ ...base, totalMarks: 50.555 }).success).toBe(false);
    expect(updateExamSchema.safeParse({ weight: 1.234 }).success).toBe(false);
    expect(createExamSchema.safeParse({ ...base, totalMarks: 0 }).success).toBe(false);
    expect(updateExamSchema.safeParse({ weight: 500.01 }).success).toBe(false);
  });
});
