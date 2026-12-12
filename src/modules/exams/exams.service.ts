import { MarkStatus, Prisma, ResultSnapshotStatus } from '@prisma/client';

import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import { JwtUser, RequestAuditContext } from '../../common/types/auth.types';
import { buildPagination } from '../../common/utils/pagination';
import { AUDIT_EVENT } from '../../constants/audit-events';
import { PERMISSIONS } from '../../constants/permissions';
import { prisma } from '../../db/prisma';
import { AuditService } from '../audit/audit.service';
import { schoolCountryName } from '../locations/eac-countries.constant';
import {
  BulkConductGradesInput,
  BulkExamMarksInput,
  ConductGradesQueryInput,
  CreateExamInput,
  CreateGradingSchemeInput,
  AllMarksLedgerQueryInput,
  ListExamsQueryInput,
  MarksGridQueryInput,
  MarksGridSaveInput,
  MyExamScheduleQueryInput,
  ParentReportCardsQueryInput,
  ReportCardsCatalogQueryInput,
  ReportCardsQueryInput,
  MidTermReportQueryInput,
  ResultsActionInput,
  GenerateYearlyReportCardsInput,
  UpdateExamInput,
} from './exams.schemas';
import { computeSubjectScore } from './marks-calculation';
import { createMidTermToken, isMidTermToken, readMidTermToken } from './mid-term-verification';
import {
  loadLedgerConductDisplayMap,
  loadTermConductDisplayMap,
  loadTermConductNumbersMap,
  loadYearlyConductDisplayMap,
} from '../conduct-marks/conduct-marks.helpers';
import {
  buildReportCardPdfBuffer,
  buildReportCardsPdfBuffer,
  type ReportCardPayload,
  type ReportCardTemplateData,
} from './report-card-pdf';
import {
  buildYearlyReportCardSubjects,
  isYearlyAggregationTerm,
  type ExamForTermRollup,
} from './yearly-report-payload';

type GradingBand = {
  min: number;
  max: number;
  grade: string;
  remark?: string;
};

/** Keep marks at two decimal places (matches the API validation). */
const roundMark = (value: number) => Math.round(value * 100) / 100;

/** CAT / EXAM parts of a subject total shown on the marks ledger (CAT + EXAM = TOT). */
type LedgerMarkParts = {
  catShare: number | null;
  examShare: number | null;
  catObtained: number;
  catMax: number;
  examObtained: number;
  examMax: number;
};

export class ExamsService {
  private readonly auditService = new AuditService();

  async listGradingSchemes(tenantId: string) {
    const items = await prisma.gradingScheme.findMany({
      where: {
        tenantId,
        isActive: true,
      },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }, { version: 'desc' }],
    });

    return items.map(item => this.mapGradingScheme(item));
  }

  async createGradingScheme(
    tenantId: string,
    input: CreateGradingSchemeInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const rules = this.normalizeGradingRules(input.rules as GradingBand[]);
    const current = await prisma.gradingScheme.findFirst({
      where: {
        tenantId,
        name: input.name,
      },
      orderBy: [{ version: 'desc' }],
      select: { version: true },
    });

    const created = await prisma.$transaction(async tx => {
      if (input.isDefault) {
        await tx.gradingScheme.updateMany({
          where: { tenantId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.gradingScheme.create({
        data: {
          tenantId,
          name: input.name,
          version: (current?.version ?? 0) + 1,
          description: input.description,
          rules,
          isDefault: input.isDefault,
          createdByUserId: actor.sub,
          updatedByUserId: actor.sub,
        },
      });
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.GRADING_SCHEME_CREATED,
      entity: 'GradingScheme',
      entityId: created.id,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: { name: created.name, version: created.version, isDefault: created.isDefault },
    });

    return this.mapGradingScheme(created);
  }

  async createExam(
    tenantId: string,
    input: CreateExamInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const scope = await this.resolveExamScope(
      tenantId,
      {
        termId: input.termId,
        classRoomId: input.classRoomId,
        subjectId: input.subjectId,
      },
      actor
    );
    const gradingScheme = await this.getGradingSchemeForUse(tenantId, input.gradingSchemeId);

    try {
      const created = await prisma.exam.create({
        data: {
          tenantId,
          academicYearId: scope.term.academicYearId,
          termId: input.termId,
          classRoomId: input.classRoomId,
          subjectId: input.subjectId,
          gradingSchemeId: gradingScheme.id,
          teacherUserId: scope.teacherUserId,
          examType: input.examType ?? 'EXAM',
          name: input.name,
          description: input.description,
          totalMarks: input.totalMarks,
          weight: input.weight,
          examDate: input.examDate ? new Date(input.examDate) : null,
          createdByUserId: actor.sub,
          updatedByUserId: actor.sub,
        },
        include: this.examListInclude,
      });

      await this.auditService.log({
        tenantId,
        actorUserId: actor.sub,
        event: AUDIT_EVENT.EXAM_CREATED,
        entity: 'Exam',
        entityId: created.id,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        payload: {
          termId: input.termId,
          classRoomId: input.classRoomId,
          subjectId: input.subjectId,
          gradingSchemeId: gradingScheme.id,
        },
      });

      return {
        ...this.mapExamSummary(created),
        resultStatus: 'UNLOCKED' as const,
      };
    } catch (error) {
      this.handleUniqueError(error, 'Exam already exists for this term, class, and subject');
      throw error;
    }
  }

  async listExams(tenantId: string, query: ListExamsQueryInput, actor: JwtUser) {
    const where: Prisma.ExamWhereInput = {
      tenantId,
      isActive: true,
      ...(query.termId ? { termId: query.termId } : {}),
      ...(query.classId ? { classRoomId: query.classId } : {}),
      ...(query.subjectId ? { subjectId: query.subjectId } : {}),
      ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
    };

    if (query.q) {
      where.OR = [
        { name: { contains: query.q, mode: 'insensitive' } },
        { subject: { name: { contains: query.q, mode: 'insensitive' } } },
        { classRoom: { name: { contains: query.q, mode: 'insensitive' } } },
      ];
    }

    if (this.isTeacherOnly(actor)) {
      where.teacherUserId = actor.sub;
    }

    const skip = (query.page - 1) * query.pageSize;
    const [totalItems, items] = await prisma.$transaction([
      prisma.exam.count({ where }),
      prisma.exam.findMany({
        where,
        skip,
        take: query.pageSize,
        include: this.examListInclude,
        orderBy: [{ createdAt: 'desc' }, { name: 'asc' }],
      }),
    ]);

    const statusRows = items.length
      ? await prisma.resultSnapshot.findMany({
          where: {
            tenantId,
            OR: items.map(item => ({ termId: item.termId, classRoomId: item.classRoomId })),
          },
          select: {
            termId: true,
            classRoomId: true,
            status: true,
          },
        })
      : [];

    const statusByScope = new Map<string, 'LOCKED' | 'PUBLISHED'>();
    for (const row of statusRows) {
      const key = `${row.termId}:${row.classRoomId}`;
      const next = row.status === ResultSnapshotStatus.PUBLISHED ? 'PUBLISHED' : 'LOCKED';
      const current = statusByScope.get(key);
      if (!current || next === 'PUBLISHED') {
        statusByScope.set(key, next);
      }
    }

    return {
      items: items.map(item => ({
        ...this.mapExamSummary(item),
        resultStatus: statusByScope.get(`${item.termId}:${item.classRoomId}`) ?? 'UNLOCKED',
      })),
      pagination: buildPagination(query.page, query.pageSize, totalItems),
    };
  }

  async getExamDetail(tenantId: string, examId: string, actor: JwtUser) {
    const exam = await this.getExamForRead(tenantId, examId, actor);
    const students = await this.getClassStudents(tenantId, exam.academicYearId, exam.classRoomId);
    const lockedSnapshot = await prisma.resultSnapshot.findFirst({
      where: { tenantId, termId: exam.termId, classRoomId: exam.classRoomId },
      select: { status: true },
    });
    const markByStudentId = new Map(exam.marks.map((mark: any) => [mark.studentId, mark]));

    return {
      ...this.mapExamSummary(exam),
      resultStatus:
        lockedSnapshot?.status === ResultSnapshotStatus.PUBLISHED
          ? 'PUBLISHED'
          : lockedSnapshot
            ? 'LOCKED'
            : 'UNLOCKED',
      students: students.map(student => ({
        id: student.id,
        studentCode: student.studentCode,
        firstName: student.firstName,
        lastName: student.lastName,
        marksObtained: markByStudentId.get(student.id)?.marksObtained ?? null,
        status: markByStudentId.get(student.id)?.status ?? null,
      })),
      warnings: {
        missingCount: students.filter(
          student => !this.isExamMarkComplete(markByStudentId.get(student.id))
        ).length,
      },
    };
  }

  async updateExam(
    tenantId: string,
    examId: string,
    input: UpdateExamInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const exam = await this.getExamForManage(tenantId, examId, actor);
    await this.ensureResultsUnlocked(tenantId, exam.termId, exam.classRoomId);

    const nextTermId = input.termId ?? exam.termId;
    const nextClassRoomId = input.classRoomId ?? exam.classRoomId;
    const nextSubjectId = input.subjectId ?? exam.subjectId;
    const scopeChanged =
      nextTermId !== exam.termId ||
      nextClassRoomId !== exam.classRoomId ||
      nextSubjectId !== exam.subjectId;

    if (scopeChanged && exam.marks.length > 0) {
      throw new AppError(
        409,
        'EXAM_SCOPE_LOCKED_BY_MARKS',
        'Remove existing marks before changing the term, class, or subject for this exam'
      );
    }

    let nextAcademicYearId = exam.academicYearId;
    let nextTeacherUserId = exam.teacherUserId;

    if (scopeChanged) {
      const scope = await this.resolveExamScope(
        tenantId,
        {
          termId: nextTermId,
          classRoomId: nextClassRoomId,
          subjectId: nextSubjectId,
        },
        actor,
        exam.teacherUserId
      );
      await this.ensureResultsUnlocked(tenantId, nextTermId, nextClassRoomId);
      nextAcademicYearId = scope.term.academicYearId;
      nextTeacherUserId = scope.teacherUserId;
    }

    let nextGradingSchemeId = exam.gradingSchemeId;
    if (input.gradingSchemeId !== undefined) {
      const gradingScheme = await this.getGradingSchemeForUse(
        tenantId,
        input.gradingSchemeId ?? undefined
      );
      nextGradingSchemeId = gradingScheme.id;
    }

    const nextTotalMarks = input.totalMarks ?? exam.totalMarks;
    const highestRecordedMark = exam.marks.reduce(
      (highest, mark: any) => Math.max(highest, mark.marksObtained ?? 0),
      0
    );
    if (nextTotalMarks < highestRecordedMark) {
      throw new AppError(
        400,
        'EXAM_TOTAL_MARKS_TOO_LOW',
        `Total marks cannot be lower than the highest recorded mark (${highestRecordedMark})`
      );
    }

    try {
      const updated = await prisma.exam.update({
        where: { id: exam.id },
        data: {
          academicYearId: nextAcademicYearId,
          termId: nextTermId,
          classRoomId: nextClassRoomId,
          subjectId: nextSubjectId,
          gradingSchemeId: nextGradingSchemeId,
          teacherUserId: nextTeacherUserId,
          examType: input.examType ?? exam.examType ?? 'EXAM',
          name: input.name ?? exam.name,
          description:
            input.description !== undefined ? input.description || null : exam.description,
          totalMarks: nextTotalMarks,
          weight: input.weight ?? exam.weight,
          examDate:
            input.examDate !== undefined
              ? input.examDate
                ? new Date(input.examDate)
                : null
              : exam.examDate,
          updatedByUserId: actor.sub,
        },
        include: this.examListInclude,
      });

      await this.auditService.log({
        tenantId,
        actorUserId: actor.sub,
        event: AUDIT_EVENT.EXAM_UPDATED,
        entity: 'Exam',
        entityId: updated.id,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        payload: {
          scopeChanged,
          previousScope: {
            termId: exam.termId,
            classRoomId: exam.classRoomId,
            subjectId: exam.subjectId,
          },
          nextScope: {
            termId: nextTermId,
            classRoomId: nextClassRoomId,
            subjectId: nextSubjectId,
          },
          totalMarks: updated.totalMarks,
          weight: updated.weight,
          examType: updated.examType,
        },
      });

      return {
        ...this.mapExamSummary(updated),
        resultStatus: 'UNLOCKED' as const,
      };
    } catch (error) {
      this.handleUniqueError(error, 'Exam already exists for this term, class, and subject');
      throw error;
    }
  }

  async deleteExam(tenantId: string, examId: string, actor: JwtUser, context: RequestAuditContext) {
    const exam = await this.getExamForManage(tenantId, examId, actor);
    await this.ensureResultsUnlocked(tenantId, exam.termId, exam.classRoomId);

    await prisma.exam.delete({
      where: { id: exam.id },
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.EXAM_DELETED,
      entity: 'Exam',
      entityId: exam.id,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        name: exam.name,
        termId: exam.termId,
        classRoomId: exam.classRoomId,
        subjectId: exam.subjectId,
        marksDeletedCount: exam.marks.length,
      },
    });

    return {
      id: exam.id,
      deleted: true,
    };
  }

  async bulkSaveMarks(
    tenantId: string,
    examId: string,
    input: BulkExamMarksInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const exam = await this.getExamForManage(tenantId, examId, actor);
    await this.ensureResultsUnlocked(tenantId, exam.termId, exam.classRoomId);

    const students = await this.getClassStudents(tenantId, exam.academicYearId, exam.classRoomId);
    const studentIds = new Set(students.map(student => student.id));

    for (const entry of input.entries) {
      if (!studentIds.has(entry.studentId)) {
        throw new AppError(
          400,
          'EXAM_MARK_STUDENT_INVALID',
          'Student is not enrolled in this class for the exam academic year'
        );
      }

      const status = entry.status ?? MarkStatus.PRESENT;
      if (entry.marksObtained != null && status !== MarkStatus.PRESENT) {
        throw new AppError(
          400,
          'EXAM_MARK_STATUS_CONFLICT',
          'Numeric marks require status PRESENT'
        );
      }

      if (entry.marksObtained != null && entry.marksObtained > exam.totalMarks) {
        throw new AppError(400, 'EXAM_MARK_OUT_OF_RANGE', `Marks cannot exceed ${exam.totalMarks}`);
      }
    }

    const existingMarks = await prisma.examMark.findMany({
      where: { tenantId, examId },
      select: { id: true, studentId: true },
    });
    const existingByStudentId = new Map(existingMarks.map(mark => [mark.studentId, mark]));

    await prisma.$transaction(async tx => {
      for (const entry of input.entries) {
        const existing = existingByStudentId.get(entry.studentId);
        const status = entry.status ?? MarkStatus.PRESENT;

        if (entry.marksObtained == null) {
          if (status === MarkStatus.ABSENT || status === MarkStatus.EXCUSED) {
            await tx.examMark.upsert({
              where: {
                tenantId_examId_studentId: {
                  tenantId,
                  examId,
                  studentId: entry.studentId,
                },
              },
              update: {
                marksObtained: null,
                status,
                updatedByUserId: actor.sub,
              },
              create: {
                tenantId,
                examId,
                studentId: entry.studentId,
                marksObtained: null,
                status,
                enteredByUserId: actor.sub,
                updatedByUserId: actor.sub,
              },
            });
          } else if (existing) {
            await tx.examMark.delete({ where: { id: existing.id } });
          }
          continue;
        }

        await tx.examMark.upsert({
          where: {
            tenantId_examId_studentId: {
              tenantId,
              examId,
              studentId: entry.studentId,
            },
          },
          update: {
            marksObtained: entry.marksObtained,
            status: MarkStatus.PRESENT,
            updatedByUserId: actor.sub,
          },
          create: {
            tenantId,
            examId,
            studentId: entry.studentId,
            marksObtained: entry.marksObtained,
            status: MarkStatus.PRESENT,
            enteredByUserId: actor.sub,
            updatedByUserId: actor.sub,
          },
        });
      }

      await tx.exam.update({
        where: { id: exam.id },
        data: { updatedByUserId: actor.sub },
      });
    });

    const refreshedMarks = await prisma.examMark.findMany({
      where: { tenantId, examId },
      select: { studentId: true, marksObtained: true, status: true },
    });
    const markByStudentId = new Map(refreshedMarks.map(mark => [mark.studentId, mark]));
    const missingStudentIds = students
      .filter(student => !this.isExamMarkComplete(markByStudentId.get(student.id)))
      .map(student => student.id);

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.EXAM_MARKS_SAVED,
      entity: 'Exam',
      entityId: exam.id,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        entriesCount: input.entries.length,
        missingCount: missingStudentIds.length,
      },
    });

    return {
      exam: this.mapExamSummary(exam),
      savedCount: refreshedMarks.length,
      warnings: {
        missingCount: missingStudentIds.length,
        missingStudentIds,
      },
    };
  }

  async getMarksGrid(tenantId: string, query: MarksGridQueryInput, actor: JwtUser) {
    const scope = await this.getResultScope(tenantId, query.termId, query.classRoomId);
    const students = await this.getClassStudents(
      tenantId,
      scope.academicYear.id,
      query.classRoomId
    );
    const [examsResult, conductByStudentId] = await Promise.all([
      prisma.exam.findMany({
        where: {
          tenantId,
          termId: query.termId,
          classRoomId: query.classRoomId,
          isActive: true,
        },
        include: {
          subject: { select: { id: true, code: true, name: true } },
          marks: { select: { studentId: true, marksObtained: true, status: true } },
        },
      }),
      loadTermConductDisplayMap({
        tenantId,
        academicYearId: scope.academicYear.id,
        termId: query.termId,
        classRoomId: query.classRoomId,
        studentIds: students.map(s => s.id),
      }),
    ]);
    let exams = examsResult;

    if (this.isTeacherOnly(actor)) {
      const courses = await prisma.course.findMany({
        where: {
          tenantId,
          academicYearId: scope.academicYear.id,
          classRoomId: query.classRoomId,
          isActive: true,
          teacherUserId: actor.sub,
        },
        select: { subjectId: true },
      });
      const allowedSubjectIds = new Set(courses.map(c => c.subjectId).filter(Boolean) as string[]);
      if (allowedSubjectIds.size > 0) {
        exams = exams.filter(e => allowedSubjectIds.has(e.subjectId));
      }
    }

    const policies = await prisma.subjectAssessmentPolicy.findMany({
      where: { tenantId, termId: query.termId, classRoomId: query.classRoomId },
      select: { subjectId: true, continuousWeight: true, examWeight: true, passMark: true },
    });
    const policyBySubjectId = new Map(policies.map(p => [p.subjectId, p]));

    const subjectMap = new Map<string, { id: string; code: string; name: string }>();
    const examsBySubjectId = new Map<string, typeof exams>();
    for (const exam of exams) {
      if (!subjectMap.has(exam.subjectId)) {
        subjectMap.set(exam.subjectId, {
          id: exam.subject.id,
          code: exam.subject.code,
          name: exam.subject.name,
        });
      }
      if (!examsBySubjectId.has(exam.subjectId)) {
        examsBySubjectId.set(exam.subjectId, []);
      }
      examsBySubjectId.get(exam.subjectId)!.push(exam);
    }

    const subjectIds = Array.from(subjectMap.keys()).sort();
    const subjects = subjectIds.map(id => subjectMap.get(id)!);

    const defaultPolicy = { continuousWeight: 40, examWeight: 60, passMark: 50 };

    const studentRows = students.map((student, index) => {
      const subjectMarks = subjectIds.map(subjectId => {
        const list = examsBySubjectId.get(subjectId) ?? [];
        const caExams = list
          .filter(e => e.examType === 'CAT')
          .sort((a, b) => a.name.localeCompare(b.name));
        const termExams = list.filter(e => e.examType === 'EXAM');
        // OFFICIAL FORMULA (Rev #27): Total = CAT Marks + Exam Marks (raw sum).
        // Percentage = (catObtained + examObtained) / (catMax + examMax) * 100.
        // Policy weights are NOT used for the total (passMark only).
        const toEntry = (exam: (typeof exams)[number]) => {
          const m = exam.marks.find(mk => mk.studentId === student.id);
          if (!m) return null;
          if (m.status !== MarkStatus.PRESENT || m.marksObtained == null) {
            return { obtained: null, max: exam.totalMarks, present: false as const, hasRecord: true };
          }
          return { obtained: m.marksObtained, max: exam.totalMarks, present: true as const, hasRecord: true };
        };
        const catEntries = caExams.map(toEntry).filter((e): e is NonNullable<typeof e> => e != null);
        const examEntries = termExams.map(toEntry).filter((e): e is NonNullable<typeof e> => e != null);
        const score = computeSubjectScore({
          cat: catEntries.map(e => ({ obtained: e.obtained, max: e.max, present: e.present })),
          exam: examEntries.map(e => ({ obtained: e.obtained, max: e.max, present: e.present })),
        });
        // Absent handling: computeSubjectScore keeps max for present=false.
        // Exams with no mark record at all contribute nothing (hasAny=false).

        return {
          subjectId,
          testMarks: score.testPercent,
          examMarks: score.examPercent,
          total: score.hasAny ? score.total : 0,
        };
      });
      const rowTotal = subjectMarks.reduce((sum, s) => sum + s.total, 0);
      return {
        index: index + 1,
        studentId: student.id,
        studentCode: student.studentCode,
        firstName: student.firstName,
        lastName: student.lastName,
        subjectMarks,
        total: Number(rowTotal.toFixed(2)),
      };
    });

    const withRank = studentRows.map(r => ({ ...r, rank: 0 })).sort((a, b) => b.total - a.total);
    let rank = 1;
    for (const r of withRank) {
      r.rank = rank++;
    }

    const resultsLocked = await prisma.resultSnapshot.findFirst({
      where: {
        tenantId,
        termId: query.termId,
        classRoomId: query.classRoomId,
      },
      select: { id: true },
    });

    const studentsWithConduct = withRank.map(r => {
      const cg = conductByStudentId.get(r.studentId)!;
      return {
        ...r,
        conduct: { grade: cg.grade, remark: cg.remark ?? null },
      };
    });

    return {
      academicYear: scope.academicYear,
      term: scope.term,
      classRoom: scope.classRoom,
      subjects,
      students: studentsWithConduct,
      marksEditable: !resultsLocked,
    };
  }

  /**
   * Flat list of subject-level marks for all students, grouped ranking per (term + class).
   * Same subject score rules as {@link getMarksGrid}.
   */
  async listAllMarksLedger(tenantId: string, query: AllMarksLedgerQueryInput, actor: JwtUser) {
    const filterYear = query.academicYearId
      ? await prisma.academicYear.findFirst({
          where: { id: query.academicYearId, tenantId, isActive: true },
          select: { id: true, name: true },
        })
      : null;
    if (query.academicYearId && !filterYear) {
      throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found');
    }

    const responseAcademicYear = filterYear ?? {
      id: 'all',
      name: 'All academic years',
    };

    if (query.termId) {
      const term = await prisma.term.findFirst({
        where: { id: query.termId, tenantId, isActive: true },
        select: { academicYearId: true },
      });
      if (!term) {
        throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');
      }
      if (query.academicYearId && term.academicYearId !== query.academicYearId) {
        throw new AppError(
          400,
          'TERM_YEAR_MISMATCH',
          'Term does not belong to the selected academic year'
        );
      }
    }

    if (query.classRoomId) {
      const cr = await prisma.classRoom.findFirst({
        where: { id: query.classRoomId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!cr) {
        throw new AppError(404, 'CLASS_ROOM_NOT_FOUND', 'Class not found');
      }
    }

    const exams = await prisma.exam.findMany({
      where: {
        tenantId,
        isActive: true,
        ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
        ...(query.termId ? { termId: query.termId } : {}),
        ...(query.classRoomId ? { classRoomId: query.classRoomId } : {}),
      },
      include: {
        subject: { select: { id: true, code: true, name: true } },
        term: { select: { id: true, name: true } },
        academicYear: { select: { id: true, name: true } },
        marks: { select: { studentId: true, marksObtained: true, status: true } },
      },
    });

    const scheme = await this.getGradingSchemeForUse(tenantId);
    const rules = scheme.rules as unknown as GradingBand[];

    if (exams.length === 0) {
      return {
        academicYear: responseAcademicYear,
        subjects: [],
        items: [],
        pagination: buildPagination(query.page, query.pageSize, 0),
      };
    }

    const distinctYearIds = [...new Set(exams.map(e => e.academicYearId))];

    const byGroup = new Map<string, typeof exams>();
    for (const e of exams) {
      const k = `${e.academicYearId}:${e.termId}:${e.classRoomId}`;
      if (!byGroup.has(k)) {
        byGroup.set(k, []);
      }
      byGroup.get(k)!.push(e);
    }

    const classIds = [...new Set(exams.map(e => e.classRoomId))];
    const allowedByYearClass = new Map<string, Set<string>>();
    if (this.isTeacherOnly(actor)) {
      const courses = await prisma.course.findMany({
        where: {
          tenantId,
          classRoomId: { in: classIds },
          teacherUserId: actor.sub,
          isActive: true,
          ...(query.academicYearId
            ? { academicYearId: query.academicYearId }
            : { academicYearId: { in: distinctYearIds } }),
        },
        select: { subjectId: true, classRoomId: true, academicYearId: true },
      });
      for (const c of courses) {
        if (!c.subjectId) {
          continue;
        }
        const ycKey = `${c.academicYearId}:${c.classRoomId}`;
        if (!allowedByYearClass.has(ycKey)) {
          allowedByYearClass.set(ycKey, new Set());
        }
        allowedByYearClass.get(ycKey)!.add(c.subjectId);
      }
    }

    const pairList = [...byGroup.keys()].map(k => {
      const [, termId, classRoomId] = k.split(':');
      return { termId, classRoomId };
    });
    const policies = await prisma.subjectAssessmentPolicy.findMany({
      where: {
        tenantId,
        OR: pairList.map(p => ({ termId: p.termId, classRoomId: p.classRoomId })),
      },
      select: {
        termId: true,
        classRoomId: true,
        subjectId: true,
        continuousWeight: true,
        examWeight: true,
        passMark: true,
      },
    });
    const policyByKey = new Map(
      policies.map(p => [`${p.termId}:${p.classRoomId}:${p.subjectId}`, p])
    );

    const enrollments = await prisma.studentEnrollment.findMany({
      where: {
        tenantId,
        academicYearId: query.academicYearId ? query.academicYearId : { in: distinctYearIds },
        classRoomId: { in: classIds },
        isActive: true,
        student: { deletedAt: null, isActive: true },
      },
      select: {
        academicYearId: true,
        classRoomId: true,
        student: {
          select: { id: true, studentCode: true, firstName: true, lastName: true },
        },
      },
      orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
    });
    const studentsByYearClass = new Map<string, Array<(typeof enrollments)[number]['student']>>();
    for (const en of enrollments) {
      const ycKey = `${en.academicYearId}:${en.classRoomId}`;
      if (!studentsByYearClass.has(ycKey)) {
        studentsByYearClass.set(ycKey, []);
      }
      const list = studentsByYearClass.get(ycKey)!;
      if (!list.some(s => s.id === en.student.id)) {
        list.push(en.student);
      }
    }

    const classRows = await prisma.classRoom.findMany({
      where: { id: { in: classIds }, tenantId },
      select: { id: true, code: true, name: true },
    });
    const classById = new Map(classRows.map(c => [c.id, c]));

    const defaultPolicy = { continuousWeight: 40, examWeight: 60, passMark: 50 };

    type SubjectCell = {
      subjectId: string;
      testMarks: number | null;
      examMarks: number | null;
      total: number;
    } & LedgerMarkParts;

    type GroupLedgerRow = {
      academicYear: { id: string; name: string };
      term: { id: string; name: string };
      classRoom: { id: string; code: string; name: string };
      student: {
        id: string;
        studentCode: string;
        firstName: string;
        lastName: string;
      };
      rank: number;
      studentTermTotal: number;
      studentTermAverage: number;
      subjectScores: Array<{
        subjectId: string;
        subject: { id: string; code: string; name: string };
        testPercent: number | null;
        examPercent: number | null;
        subjectScore: number;
        grade: string;
        remark: string;
      } & LedgerMarkParts>;
    };

    const groupRows: GroupLedgerRow[] = [];

    for (const [, groupExams] of byGroup) {
      const academicYearId = groupExams[0].academicYearId;
      const termId = groupExams[0].termId;
      const classRoomId = groupExams[0].classRoomId;
      const yearMeta = groupExams[0].academicYear;
      let gExams = groupExams;
      if (this.isTeacherOnly(actor)) {
        const allowed = allowedByYearClass.get(`${academicYearId}:${classRoomId}`);
        if (!allowed || allowed.size === 0) {
          continue;
        }
        gExams = gExams.filter(e => allowed.has(e.subjectId));
        if (gExams.length === 0) {
          continue;
        }
      }

      const termMeta = groupExams[0].term;
      const cls = classById.get(classRoomId);
      if (!cls) {
        continue;
      }

      const students = studentsByYearClass.get(`${academicYearId}:${classRoomId}`) ?? [];
      if (students.length === 0) {
        continue;
      }

      const subjectMap = new Map<string, { id: string; code: string; name: string }>();
      const examsBySubjectId = new Map<string, typeof gExams>();
      for (const exam of gExams) {
        if (!subjectMap.has(exam.subjectId)) {
          subjectMap.set(exam.subjectId, {
            id: exam.subject.id,
            code: exam.subject.code,
            name: exam.subject.name,
          });
        }
        if (!examsBySubjectId.has(exam.subjectId)) {
          examsBySubjectId.set(exam.subjectId, []);
        }
        examsBySubjectId.get(exam.subjectId)!.push(exam);
      }
      const subjectIds = Array.from(subjectMap.keys()).sort();

      const pctFor = (exam: (typeof gExams)[number], sid: string): number | null => {
        const m = exam.marks.find(mk => mk.studentId === sid);
        if (!m || m.status !== MarkStatus.PRESENT || m.marksObtained == null) {
          return null;
        }
        return exam.totalMarks > 0 ? (m.marksObtained / exam.totalMarks) * 100 : 0;
      };

      const studentAgg = students.map(student => {
        const subjectMarks: SubjectCell[] = subjectIds.map(subjectId => {
          const list = examsBySubjectId.get(subjectId) ?? [];
          const caExams = list
            .filter(e => e.examType === 'CAT')
            .sort((a, b) => a.name.localeCompare(b.name));
          const termExams = list.filter(e => e.examType === 'EXAM');
          // OFFICIAL FORMULA (Rev #27): Total = CAT + EXAM raw-sum percentage.
          const entryFor = (exam: (typeof gExams)[number]) => {
            const m = exam.marks.find(mk => mk.studentId === student.id);
            if (!m) return null;
            if (m.status !== MarkStatus.PRESENT || m.marksObtained == null) {
              return { obtained: null, max: exam.totalMarks, present: false as const };
            }
            return { obtained: m.marksObtained, max: exam.totalMarks, present: true as const };
          };
          const score = computeSubjectScore({
            cat: caExams.map(entryFor).filter((e): e is NonNullable<typeof e> => e != null),
            exam: termExams.map(entryFor).filter((e): e is NonNullable<typeof e> => e != null),
          });

          return {
            subjectId,
            testMarks: score.testPercent,
            examMarks: score.examPercent,
            total: score.hasAny ? score.total : 0,
            catShare: score.catShare,
            examShare: score.examShare,
            catObtained: score.catObtained,
            catMax: score.catMax,
            examObtained: score.examObtained,
            examMax: score.examMax,
          };
        });
        const rowTotal = subjectMarks.reduce((sum, s) => sum + s.total, 0);
        const avg = subjectMarks.length ? rowTotal / subjectMarks.length : 0;
        return {
          student,
          subjectMarks,
          rowTotal: Number(rowTotal.toFixed(2)),
          avg: Number(avg.toFixed(2)),
        };
      });

      const sortedForRank = [...studentAgg].sort((a, b) => b.rowTotal - a.rowTotal);
      const rankByStudentId = new Map<string, number>();
      let r = 1;
      for (let i = 0; i < sortedForRank.length; i++) {
        if (i > 0 && sortedForRank[i].rowTotal < sortedForRank[i - 1].rowTotal) {
          r = i + 1;
        }
        rankByStudentId.set(sortedForRank[i].student.id, r);
      }

      for (const agg of studentAgg) {
        const rank = rankByStudentId.get(agg.student.id) ?? 1;
        const subjectScores = subjectIds.map((subjectId, si) => {
          const sm = agg.subjectMarks[si];
          const subj = subjectMap.get(subjectId)!;
          const band = this.resolveBand(rules, sm.total);
          return {
            subjectId,
            subject: subj,
            testPercent: sm.testMarks,
            examPercent: sm.examMarks,
            subjectScore: sm.total,
            catShare: sm.catShare,
            examShare: sm.examShare,
            catObtained: sm.catObtained,
            catMax: sm.catMax,
            examObtained: sm.examObtained,
            examMax: sm.examMax,
            grade: band.grade,
            remark: band.remark,
          };
        });
        groupRows.push({
          academicYear: { id: yearMeta.id, name: yearMeta.name },
          term: { id: termMeta.id, name: termMeta.name },
          classRoom: { id: cls.id, code: cls.code, name: cls.name },
          student: agg.student,
          rank,
          studentTermTotal: agg.rowTotal,
          studentTermAverage: agg.avg,
          subjectScores,
        });
      }
    }

    let filteredGroups = groupRows;
    if (query.studentId) {
      filteredGroups = filteredGroups.filter(g => g.student.id === query.studentId);
    }
    const q = query.q?.trim().toLowerCase();
    if (q) {
      filteredGroups = filteredGroups.filter(row => {
        const fn = row.student.firstName.toLowerCase();
        const ln = row.student.lastName.toLowerCase();
        const full = `${fn} ${ln}`;
        return fn.includes(q) || ln.includes(q) || full.includes(q);
      });
    }

    const subjectMetaById = new Map<string, { id: string; code: string; name: string }>();
    for (const g of filteredGroups) {
      for (const s of g.subjectScores) {
        if (!subjectMetaById.has(s.subjectId)) {
          subjectMetaById.set(s.subjectId, s.subject);
        }
      }
    }
    const globalSubjects = Array.from(subjectMetaById.keys())
      .sort()
      .map(id => subjectMetaById.get(id)!);

    const dir = query.sortDir === 'desc' ? -1 : 1;
    const sortedGroups = [...filteredGroups].sort((a, b) => {
      let cmp = 0;
      switch (query.sortBy) {
        case 'rank':
          cmp = a.rank - b.rank;
          break;
        case 'studentName':
          cmp = `${a.student.lastName} ${a.student.firstName}`.localeCompare(
            `${b.student.lastName} ${b.student.firstName}`
          );
          break;
        case 'classCode':
          cmp = a.classRoom.code.localeCompare(b.classRoom.code);
          break;
        case 'term':
          cmp = a.term.name.localeCompare(b.term.name);
          break;
        case 'subject':
          cmp = (a.subjectScores[0]?.subject.name ?? '').localeCompare(
            b.subjectScores[0]?.subject.name ?? ''
          );
          break;
        case 'total':
          cmp = a.studentTermTotal - b.studentTermTotal;
          break;
        case 'average':
          cmp = a.studentTermAverage - b.studentTermAverage;
          break;
        default:
          cmp = a.rank - b.rank;
      }
      if (cmp !== 0) {
        return cmp * dir;
      }
      return `${a.student.lastName} ${a.student.firstName}`.localeCompare(
        `${b.student.lastName} ${b.student.firstName}`
      );
    });

    const totalItems = sortedGroups.length;
    const start = (query.page - 1) * query.pageSize;
    const pageGroups = sortedGroups.slice(start, start + query.pageSize);

    const conductMap =
      pageGroups.length === 0
        ? new Map<string, { grade: string; remark: string | null }>()
        : await loadLedgerConductDisplayMap({
            tenantId,
            keys: pageGroups.map(g => ({
              academicYearId: g.academicYear.id,
              termId: g.term.id,
              classRoomId: g.classRoom.id,
              studentId: g.student.id,
            })),
          });

    const subjectIdsOrdered = globalSubjects.map(s => s.id);
    const items = pageGroups.map(g => {
      const ck = `${g.term.id}:${g.classRoom.id}:${g.student.id}`;
      const cg = conductMap.get(ck) ?? { grade: '100/100', remark: null };
      const termBand = this.resolveBand(rules, g.studentTermAverage);
      const scores: Record<
        string,
        ({
          testPercent: number | null;
          examPercent: number | null;
          subjectScore: number;
          grade: string;
          remark: string;
        } & LedgerMarkParts) | null
      > = {};
      for (const sid of subjectIdsOrdered) {
        const found = g.subjectScores.find(x => x.subjectId === sid);
        scores[sid] = found
          ? {
              testPercent: found.testPercent,
              examPercent: found.examPercent,
              subjectScore: found.subjectScore,
              catShare: found.catShare,
              examShare: found.examShare,
              catObtained: found.catObtained,
              catMax: found.catMax,
              examObtained: found.examObtained,
              examMax: found.examMax,
              grade: found.grade,
              remark: found.remark,
            }
          : null;
      }
      return {
        academicYear: g.academicYear,
        term: g.term,
        classRoom: g.classRoom,
        student: g.student,
        rank: g.rank,
        studentTermTotal: g.studentTermTotal,
        studentTermAverage: g.studentTermAverage,
        termGrade: termBand.grade,
        termRemark: termBand.remark,
        scores,
        conduct: { grade: cg.grade, remark: cg.remark ?? null },
      };
    });

    return {
      academicYear: responseAcademicYear,
      subjects: globalSubjects,
      items,
      pagination: buildPagination(query.page, query.pageSize, totalItems),
    };
  }

  async saveMarksGrid(
    tenantId: string,
    input: MarksGridSaveInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    await this.getResultScope(tenantId, input.termId, input.classRoomId);
    await this.ensureResultsUnlocked(tenantId, input.termId, input.classRoomId);

    const term = await prisma.term.findFirst({
      where: { id: input.termId, tenantId, isActive: true },
      include: { academicYear: true },
    });
    if (!term) throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');

    const defaultScheme = await this.getGradingSchemeForUse(tenantId);
    const existingExams = await prisma.exam.findMany({
      where: {
        tenantId,
        termId: input.termId,
        classRoomId: input.classRoomId,
        isActive: true,
      },
      select: { id: true, subjectId: true, examType: true, totalMarks: true },
    });
    const examKey = (subjectId: string, type: 'CAT' | 'EXAM') =>
      existingExams.find(e => e.subjectId === subjectId && e.examType === type)?.id;

    const toUpsert: Array<{ examId: string; studentId: string; marksObtained: number }> = [];
    const needCreate: Array<{ subjectId: string; examType: 'CAT' | 'EXAM' }> = [];
    const createdExamIds: string[] = [];

    for (const entry of input.entries) {
      const testVal = entry.testMarks ?? null;
      const examVal = entry.examMarks ?? null;
      const catExams = existingExams.filter(
        e => e.subjectId === entry.subjectId && e.examType === 'CAT'
      );
      const examExamId = examKey(entry.subjectId, 'EXAM');
      if (testVal != null && catExams.length === 0) {
        needCreate.push({ subjectId: entry.subjectId, examType: 'CAT' });
      }
      if (examVal != null && !examExamId) {
        needCreate.push({ subjectId: entry.subjectId, examType: 'EXAM' });
      }
    }

    const uniqueCreate = Array.from(
      new Map(needCreate.map(n => [`${n.subjectId}:${n.examType}`, n])).values()
    );
    for (const { subjectId, examType } of uniqueCreate) {
      const subject = await prisma.subject.findFirst({
        where: { id: subjectId, tenantId, isActive: true },
        select: { id: true, name: true },
      });
      if (!subject) continue;
      const created = await prisma.exam.create({
        data: {
          tenantId,
          academicYearId: term.academicYearId,
          termId: input.termId,
          classRoomId: input.classRoomId,
          subjectId,
          gradingSchemeId: defaultScheme.id,
          examType,
          name: examType === 'CAT' ? 'Test' : 'Exam',
          totalMarks: 100,
          weight: 100,
          teacherUserId: actor.sub,
          createdByUserId: actor.sub,
          updatedByUserId: actor.sub,
        },
      });
      createdExamIds.push(created.id);
      if (examType === 'CAT') {
        existingExams.push({ id: created.id, subjectId, examType: 'CAT', totalMarks: 100 });
      } else {
        existingExams.push({ id: created.id, subjectId, examType: 'EXAM', totalMarks: 100 });
      }
    }

    for (const entry of input.entries) {
      const catExams = existingExams.filter(
        e => e.subjectId === entry.subjectId && e.examType === 'CAT'
      );
      const examExam = existingExams.find(
        e => e.subjectId === entry.subjectId && e.examType === 'EXAM'
      );

      if (entry.testMarks != null) {
        for (const ce of catExams) {
          const scaled = roundMark((entry.testMarks * ce.totalMarks) / 100);
          const marksObtained = Math.min(Math.max(0, scaled), ce.totalMarks);
          toUpsert.push({ examId: ce.id, studentId: entry.studentId, marksObtained });
        }
      }

      if (entry.examMarks != null && examExam) {
        const scaled = roundMark((entry.examMarks * examExam.totalMarks) / 100);
        const marksObtained = Math.min(Math.max(0, scaled), examExam.totalMarks);
        toUpsert.push({ examId: examExam.id, studentId: entry.studentId, marksObtained });
      }
    }

    await prisma.$transaction(async tx => {
      for (const u of toUpsert) {
        await tx.examMark.upsert({
          where: {
            tenantId_examId_studentId: {
              tenantId,
              examId: u.examId,
              studentId: u.studentId,
            },
          },
          update: {
            marksObtained: u.marksObtained,
            status: MarkStatus.PRESENT,
            updatedByUserId: actor.sub,
          },
          create: {
            tenantId,
            examId: u.examId,
            studentId: u.studentId,
            marksObtained: u.marksObtained,
            status: MarkStatus.PRESENT,
            enteredByUserId: actor.sub,
            updatedByUserId: actor.sub,
          },
        });
      }
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.EXAM_MARKS_SAVED,
      entity: 'Exam',
      entityId: input.classRoomId,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: { termId: input.termId, entriesCount: input.entries.length },
    });

    return { savedCount: toUpsert.length, createdExamsCount: uniqueCreate.length };
  }

  async listConductGradesForEntry(
    tenantId: string,
    query: ConductGradesQueryInput,
    actor: JwtUser
  ) {
    this.ensureAdmin(actor);
    const scope = await this.getResultScope(tenantId, query.termId, query.classRoomId);
    const students = await this.getClassStudents(
      tenantId,
      scope.academicYear.id,
      query.classRoomId
    );
    const conductGrades = await prisma.conductGrade.findMany({
      where: {
        tenantId,
        termId: query.termId,
        classRoomId: query.classRoomId,
      },
      select: { studentId: true, grade: true, remark: true },
    });
    const gradeByStudentId = new Map(
      conductGrades.map(g => [g.studentId, { grade: g.grade, remark: g.remark }])
    );
    return {
      students: students.map(s => ({
        id: s.id,
        studentCode: s.studentCode,
        firstName: s.firstName,
        lastName: s.lastName,
        grade: gradeByStudentId.get(s.id)?.grade ?? '',
        remark: gradeByStudentId.get(s.id)?.remark ?? '',
      })),
    };
  }

  async bulkSaveConductGrades(
    tenantId: string,
    input: BulkConductGradesInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    this.ensureAdmin(actor);
    const scope = await this.getResultScope(tenantId, input.termId, input.classRoomId);

    const existing = await prisma.resultSnapshot.count({
      where: {
        tenantId,
        termId: input.termId,
        classRoomId: input.classRoomId,
      },
    });
    if (existing > 0) {
      throw new AppError(
        409,
        'RESULTS_ALREADY_LOCKED',
        'Results are locked. Unlock first to edit conduct grades'
      );
    }

    const students = await this.getClassStudents(
      tenantId,
      scope.academicYear.id,
      input.classRoomId
    );
    const studentIds = new Set(students.map(s => s.id));
    for (const entry of input.entries) {
      if (!studentIds.has(entry.studentId)) {
        throw new AppError(
          400,
          'CONDUCT_STUDENT_NOT_IN_CLASS',
          `Student ${entry.studentId} is not in this class`
        );
      }
    }

    const numMap = await loadTermConductNumbersMap({
      tenantId,
      academicYearId: scope.academicYear.id,
      termId: input.termId,
      classRoomId: input.classRoomId,
      studentIds: students.map(s => s.id),
    });

    let savedCount = 0;
    await prisma.$transaction(async tx => {
      for (const entry of input.entries) {
        const n = numMap.get(entry.studentId);
        if (!n) {
          continue;
        }
        const gradeStr = `${n.finalScore}/${n.totalMarks}`;
        await tx.conductGrade.upsert({
          where: {
            tenantId_termId_classRoomId_studentId: {
              tenantId,
              termId: input.termId,
              classRoomId: input.classRoomId,
              studentId: entry.studentId,
            },
          },
          update: {
            grade: gradeStr,
            remark: entry.remark ?? null,
            updatedByUserId: actor.sub,
          },
          create: {
            tenantId,
            academicYearId: scope.academicYear.id,
            termId: input.termId,
            classRoomId: input.classRoomId,
            studentId: entry.studentId,
            grade: gradeStr,
            remark: entry.remark ?? null,
            createdByUserId: actor.sub,
            updatedByUserId: actor.sub,
          },
        });
        savedCount += 1;
      }
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.EXAM_MARKS_SAVED,
      entity: 'ConductGrade',
      entityId: `${input.termId}:${input.classRoomId}`,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: { entriesCount: input.entries.length },
    });

    return { savedCount };
  }

  async lockResults(
    tenantId: string,
    input: ResultsActionInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    try {
      this.ensureAdmin(actor);
      const scope = await this.getResultScope(tenantId, input.termId, input.classRoomId);

      const existing = await prisma.resultSnapshot.count({
        where: {
          tenantId,
          termId: input.termId,
          classRoomId: input.classRoomId,
        },
      });
      if (existing > 0) {
        throw new AppError(
          409,
          'RESULTS_ALREADY_LOCKED',
          'Results are already locked for this term and class. Unlock first to make changes'
        );
      }

    const gradingScheme = await this.getGradingSchemeForUse(tenantId, input.gradingSchemeId);

    const termMeta = await prisma.term.findFirst({
      where: { id: input.termId, tenantId },
      select: { id: true, name: true, sequence: true, academicYearId: true },
    });
    if (termMeta && isYearlyAggregationTerm(termMeta)) {
      return this.lockYearlyResults(
        tenantId,
        input,
        actor,
        context,
        scope,
        termMeta,
        gradingScheme
      );
    }

    const exams = await prisma.exam.findMany({
      where: {
        tenantId,
        termId: input.termId,
        classRoomId: input.classRoomId,
        isActive: true,
      },
      include: {
        subject: { select: { id: true, name: true, code: true } },
        teacherUser: { select: { firstName: true, lastName: true } },
        marks: { select: { studentId: true, marksObtained: true, status: true } },
      },
      orderBy: [{ subject: { name: 'asc' } }, { name: 'asc' }],
    });

    if (!exams.length) {
      throw new AppError(
        409,
        'RESULTS_NO_EXAMS',
        'Create at least one exam before locking results'
      );
    }

    const students = await this.getClassStudents(
      tenantId,
      scope.academicYear.id,
      input.classRoomId
    );
    if (!students.length) {
      throw new AppError(
        409,
        'RESULTS_NO_STUDENTS',
        'No active students found in this class and academic year'
      );
    }

    const subjectIds = [...new Set(exams.map(e => e.subjectId))];
    const policies = await prisma.subjectAssessmentPolicy.findMany({
      where: {
        tenantId,
        termId: input.termId,
        classRoomId: input.classRoomId,
        subjectId: { in: subjectIds },
      },
    });
    const policyBySubjectId = new Map(policies.map(p => [p.subjectId, p]));

    const missing: Array<{ examId: string; studentId: string }> = [];
    for (const exam of exams) {
      const markByStudent = new Map(exam.marks.map(mark => [mark.studentId, mark]));
      for (const student of students) {
        if (!this.isExamMarkComplete(markByStudent.get(student.id))) {
          missing.push({ examId: exam.id, studentId: student.id });
        }
      }
    }

    if (missing.length) {
      throw new AppError(
        409,
        'RESULTS_MARKS_INCOMPLETE',
        'Some students are still missing marks for one or more exams',
        {
          missingCount: missing.length,
          missing: missing.slice(0, 20),
        }
      );
    }

    const conductByStudentId = await this.getConductGradesForScope(
      tenantId,
      scope.academicYear.id,
      input.termId,
      input.classRoomId,
      students.map(s => s.id)
    );

    const draftSnapshots = students.map(student =>
      this.buildStudentSnapshot({
        schoolName: scope.schoolName,
        school: scope.school,
        academicYear: scope.academicYear,
        term: scope.term,
        classRoom: scope.classRoom,
        student,
        exams,
        gradingScheme,
        policyBySubjectId,
        conduct: conductByStudentId.get(student.id),
      })
    );

    const ranking = draftSnapshots
      .slice()
      .sort((a, b) => b.payload.totals.averagePercentage - a.payload.totals.averagePercentage)
      .map((item, index) => ({ studentId: item.studentId, position: index + 1 }));
    const rankByStudentId = new Map(ranking.map(item => [item.studentId, item.position]));
    const classSize = draftSnapshots.length;

    const lockedAt = new Date();
    const created = await prisma.$transaction(async tx => {
      for (const item of draftSnapshots) {
        const payload: ReportCardPayload = {
          ...item.payload,
          totals: {
            ...item.payload.totals,
            position: rankByStudentId.get(item.studentId) ?? classSize,
            classSize,
          },
        };

        await tx.resultSnapshot.create({
          data: {
            tenantId,
            academicYearId: scope.academicYear.id,
            termId: scope.term.id,
            classRoomId: scope.classRoom.id,
            studentId: item.studentId,
            gradingSchemeId: gradingScheme.id,
            gradingSchemeVersion: gradingScheme.version,
            status: ResultSnapshotStatus.LOCKED,
            payload: payload as unknown as Prisma.InputJsonValue,
            lockedAt,
            lockedByUserId: actor.sub,
          },
        });
      }

      return draftSnapshots.length;
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.RESULTS_LOCKED,
      entity: 'ResultSnapshot',
      entityId: `${input.termId}:${input.classRoomId}`,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        termId: input.termId,
        classRoomId: input.classRoomId,
        createdSnapshots: created,
      },
    });

    return {
      status: 'LOCKED' as const,
      snapshotsCreated: created,
      classSize,
    };
    } catch (error) {
      this.handlePrismaError(error, 'lockResults');
    }
  }

  /**
   * Yearly report cards: aggregate Term 1–3 (sequences 1–3) for the same class; snapshot is stored on the yearly term.
   */
  private async lockYearlyResults(
    tenantId: string,
    input: ResultsActionInput,
    actor: JwtUser,
    context: RequestAuditContext,
    scope: {
      term: { id: string; name: string };
      academicYear: { id: string; name: string };
      classRoom: { id: string; code: string; name: string };
      school: {
        displayName: string;
        code: string | null;
        registrationNumber: string | null;
        email: string | null;
        phone: string | null;
        district: string | null;
        country: string | null;
        headTeacherName?: string | null;
        logoUrl?: string | null;
      };
      schoolName: string;
    },
    termMeta: { id: string; name: string; sequence: number; academicYearId: string },
    gradingScheme: {
      id: string;
      name: string;
      version: number;
      rules: Prisma.JsonValue;
    }
  ) {
    const teachingTerms = await prisma.term.findMany({
      where: {
        tenantId,
        academicYearId: termMeta.academicYearId,
        sequence: { in: [1, 2, 3] },
        isActive: true,
      },
      orderBy: { sequence: 'asc' },
      select: { id: true, name: true, sequence: true },
    });

    if (teachingTerms.length < 3) {
      throw new AppError(
        409,
        'RESULTS_YEARLY_TERMS_INCOMPLETE',
        'Yearly aggregation requires Term 1, Term 2, and Term 3 (sequences 1–3) in the same academic year.'
      );
    }

    const examsByTerm = await Promise.all(
      teachingTerms.map(t =>
        prisma.exam.findMany({
          where: {
            tenantId,
            termId: t.id,
            classRoomId: input.classRoomId,
            isActive: true,
          },
          include: {
            subject: { select: { id: true, name: true, code: true } },
            teacherUser: { select: { firstName: true, lastName: true } },
            marks: { select: { studentId: true, marksObtained: true, status: true } },
          },
          orderBy: [{ subject: { name: 'asc' } }, { name: 'asc' }],
        })
      )
    );

    for (let i = 0; i < examsByTerm.length; i += 1) {
      if (!examsByTerm[i].length) {
        throw new AppError(
          409,
          'RESULTS_YEARLY_NO_EXAMS',
          `Teaching term ${teachingTerms[i].name} (sequence ${teachingTerms[i].sequence}) has no exams for this class. Create exams for all three teaching terms before locking yearly results.`
        );
      }
    }

    const students = await this.getClassStudents(
      tenantId,
      scope.academicYear.id,
      input.classRoomId
    );
    if (!students.length) {
      throw new AppError(
        409,
        'RESULTS_NO_STUDENTS',
        'No active students found in this class and academic year'
      );
    }

    const subjectIds = new Set<string>();
    for (const list of examsByTerm) {
      for (const e of list) {
        subjectIds.add(e.subjectId);
      }
    }

    const policies = await prisma.subjectAssessmentPolicy.findMany({
      where: {
        tenantId,
        classRoomId: input.classRoomId,
        termId: { in: teachingTerms.map(t => t.id) },
        subjectId: { in: [...subjectIds] },
      },
    });
    const policyByTermAndSubject = new Map(
      policies.map(p => [
        `${p.termId}:${p.subjectId}`,
        {
          continuousWeight: p.continuousWeight,
          examWeight: p.examWeight,
          passMark: p.passMark,
        },
      ])
    );

    const missing: Array<{ examId: string; studentId: string }> = [];
    for (const exam of examsByTerm.flat()) {
      const markByStudent = new Map(exam.marks.map(mark => [mark.studentId, mark]));
      for (const student of students) {
        if (!this.isExamMarkComplete(markByStudent.get(student.id))) {
          missing.push({ examId: exam.id, studentId: student.id });
        }
      }
    }
    if (missing.length) {
      throw new AppError(
        409,
        'RESULTS_MARKS_INCOMPLETE',
        'Some students are still missing marks for one or more exams',
        {
          missingCount: missing.length,
          missing: missing.slice(0, 20),
        }
      );
    }

    const conductByStudentId = await loadYearlyConductDisplayMap({
      tenantId,
      academicYearId: scope.academicYear.id,
      classRoomId: input.classRoomId,
      teachingTermIds: teachingTerms.map(t => t.id),
      studentIds: students.map(s => s.id),
    });

    const toRollup = (exams: (typeof examsByTerm)[number]): ExamForTermRollup[] =>
      exams.map(e => ({
        subjectId: e.subjectId,
        examType: e.examType ?? null,
        name: e.name,
        totalMarks: e.totalMarks,
        weight: e.weight,
        marks: e.marks,
        subject: e.subject,
        teacherUser: e.teacherUser,
      }));

    const teachingTermBundles = teachingTerms.map((t, i) => ({
      termId: t.id,
      termName: t.name,
      exams: toRollup(examsByTerm[i]),
    }));

    const draftSnapshots = students.map(student =>
      this.buildYearlyStudentSnapshot({
        schoolName: scope.schoolName,
        school: scope.school,
        academicYear: scope.academicYear,
        term: scope.term,
        classRoom: scope.classRoom,
        student,
        teachingTerms: teachingTermBundles,
        gradingScheme,
        policyByTermAndSubject,
        conduct: conductByStudentId.get(student.id),
      })
    );

    const ranking = draftSnapshots
      .slice()
      .sort((a, b) => b.payload.totals.averagePercentage - a.payload.totals.averagePercentage)
      .map((item, index) => ({ studentId: item.studentId, position: index + 1 }));
    const rankByStudentId = new Map(ranking.map(item => [item.studentId, item.position]));
    const classSize = draftSnapshots.length;

    const lockedAt = new Date();
    const created = await prisma.$transaction(async tx => {
      for (const item of draftSnapshots) {
        const payload: ReportCardPayload = {
          ...item.payload,
          totals: {
            ...item.payload.totals,
            position: rankByStudentId.get(item.studentId) ?? classSize,
            classSize,
          },
        };

        await tx.resultSnapshot.create({
          data: {
            tenantId,
            academicYearId: scope.academicYear.id,
            termId: scope.term.id,
            classRoomId: scope.classRoom.id,
            studentId: item.studentId,
            gradingSchemeId: gradingScheme.id,
            gradingSchemeVersion: gradingScheme.version,
            status: ResultSnapshotStatus.LOCKED,
            payload: payload as unknown as Prisma.InputJsonValue,
            lockedAt,
            lockedByUserId: actor.sub,
          },
        });
      }

      return draftSnapshots.length;
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.RESULTS_LOCKED,
      entity: 'ResultSnapshot',
      entityId: `${input.termId}:${input.classRoomId}`,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        termId: input.termId,
        classRoomId: input.classRoomId,
        createdSnapshots: created,
        yearlyAggregation: true,
      },
    });

    return {
      status: 'LOCKED' as const,
      snapshotsCreated: created,
      classSize,
    };
  }

  async unlockResults(
    tenantId: string,
    input: ResultsActionInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    try {
      this.ensureAdmin(actor);

      const deleted = await prisma.resultSnapshot.deleteMany({
        where: {
          tenantId,
          termId: input.termId,
          classRoomId: input.classRoomId,
        },
      });

      await this.auditService.log({
        tenantId,
        actorUserId: actor.sub,
        event: AUDIT_EVENT.RESULTS_UNLOCKED,
        entity: 'ResultSnapshot',
        entityId: `${input.termId}:${input.classRoomId}`,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        payload: {
          deletedCount: deleted.count,
        },
      });

      return {
        deleted: true,
        snapshotsRemoved: deleted.count,
      };
    } catch (error) {
      this.handlePrismaError(error, 'unlockResults');
    }
  }

  async publishResults(
    tenantId: string,
    input: ResultsActionInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    try {
      this.ensureAdmin(actor);

      const snapshots = await prisma.resultSnapshot.findMany({
        where: {
          tenantId,
          termId: input.termId,
          classRoomId: input.classRoomId,
        },
        select: { id: true },
      });

      if (!snapshots.length) {
        throw new AppError(409, 'RESULTS_NOT_LOCKED', 'Lock results before publishing');
    }

    const publishedAt = new Date();
    const updated = await prisma.resultSnapshot.updateMany({
      where: {
        tenantId,
        termId: input.termId,
        classRoomId: input.classRoomId,
      },
      data: {
        status: ResultSnapshotStatus.PUBLISHED,
        publishedAt,
        publishedByUserId: actor.sub,
      },
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.RESULTS_PUBLISHED,
      entity: 'ResultSnapshot',
      entityId: `${input.termId}:${input.classRoomId}`,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        publishedCount: updated.count,
      },
    });

    return {
      status: 'PUBLISHED' as const,
      snapshotsUpdated: updated.count,
      publishedAt,
    };
    } catch (error) {
      this.handlePrismaError(error, 'publishResults');
    }
  }

  /**
   * One-click yearly report cards for a class: finds (or creates) the year's
   * "Annual" aggregation term, then locks Term 1–3 results into it and
   * optionally publishes them. The auto-created term is zero-length on the last
   * day of the academic year so it never becomes the "current" term.
   */
  async generateYearlyReportCards(
    tenantId: string,
    input: GenerateYearlyReportCardsInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    this.ensureAdmin(actor);
    if (
      input.publish &&
      !(actor.roles ?? []).includes('SUPER_ADMIN') &&
      !(actor.permissions ?? []).includes(PERMISSIONS.RESULTS_PUBLISH)
    ) {
      throw new AppError(403, 'RESULTS_FORBIDDEN', 'You are not allowed to publish results');
    }

    const academicYear = await prisma.academicYear.findFirst({
      where: { id: input.academicYearId, tenantId, isActive: true },
      select: { id: true, name: true, endDate: true },
    });
    if (!academicYear) {
      throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found');
    }

    const terms = await prisma.term.findMany({
      where: { tenantId, academicYearId: academicYear.id },
      select: { id: true, name: true, sequence: true, isActive: true },
      orderBy: { sequence: 'asc' },
    });

    let yearlyTerm = terms.find(
      t => t.isActive && t.sequence > 3 && isYearlyAggregationTerm(t)
    );
    let createdTerm = false;
    if (!yearlyTerm) {
      const maxSequence = terms.reduce((max, t) => Math.max(max, t.sequence), 3);
      const takenNames = new Set(terms.map(t => t.name.toLowerCase()));
      const name = ['Annual', 'Annual Report', `Annual ${academicYear.name}`].find(
        n => !takenNames.has(n.toLowerCase())
      ) ?? `Annual ${Date.now()}`;
      const created = await prisma.term.create({
        data: {
          tenantId,
          academicYearId: academicYear.id,
          name,
          sequence: maxSequence + 1,
          startDate: academicYear.endDate,
          endDate: academicYear.endDate,
        },
        select: { id: true, name: true, sequence: true, isActive: true },
      });
      yearlyTerm = created;
      createdTerm = true;
    }

    const action = {
      termId: yearlyTerm.id,
      classRoomId: input.classRoomId,
      gradingSchemeId: input.gradingSchemeId,
    };

    const existing = await prisma.resultSnapshot.count({
      where: { tenantId, termId: yearlyTerm.id, classRoomId: input.classRoomId },
    });
    if (existing > 0 && !input.regenerate) {
      throw new AppError(
        409,
        'RESULTS_ALREADY_LOCKED',
        'Yearly report cards already exist for this class. Choose "Regenerate" to rebuild them from the latest term marks.'
      );
    }

    // Keep the current cards so a failed rebuild (e.g. a mark was cleared) does
    // not leave students and parents with no annual report at all.
    const previous =
      existing > 0
        ? await prisma.resultSnapshot.findMany({
            where: { tenantId, termId: yearlyTerm.id, classRoomId: input.classRoomId },
          })
        : [];
    if (existing > 0) {
      await this.unlockResults(tenantId, action, actor, context);
    }

    let locked: Awaited<ReturnType<ExamsService['lockResults']>>;
    try {
      locked = await this.lockResults(tenantId, action, actor, context);
    } catch (error) {
      if (previous.length) {
        await prisma.resultSnapshot.createMany({
          data: previous.map(row => ({
            ...row,
            payload: row.payload as Prisma.InputJsonValue,
          })),
          skipDuplicates: true,
        });
      }
      throw error;
    }
    const published = input.publish
      ? await this.publishResults(tenantId, action, actor, context)
      : null;

    return {
      term: { id: yearlyTerm.id, name: yearlyTerm.name, created: createdTerm },
      status: published ? ('PUBLISHED' as const) : ('LOCKED' as const),
      snapshotsCreated: locked?.snapshotsCreated ?? 0,
      classSize: locked?.classSize ?? 0,
      regenerated: existing > 0,
    };
  }

  /**
   * Paginated list of result snapshots (report cards) for admin/teacher listing.
   */
  async listReportCardsCatalog(
    tenantId: string,
    query: ReportCardsCatalogQueryInput,
    actor: JwtUser
  ) {
    const filterYear = query.academicYearId
      ? await prisma.academicYear.findFirst({
          where: { id: query.academicYearId, tenantId, isActive: true },
          select: { id: true },
        })
      : null;
    if (query.academicYearId && !filterYear) {
      throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found');
    }

    if (query.termId) {
      const term = await prisma.term.findFirst({
        where: { id: query.termId, tenantId, isActive: true },
        select: { academicYearId: true },
      });
      if (!term) {
        throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');
      }
      if (query.academicYearId && term.academicYearId !== query.academicYearId) {
        throw new AppError(
          400,
          'TERM_YEAR_MISMATCH',
          'Term does not belong to the selected academic year'
        );
      }
    }

    if (query.classRoomId) {
      const cr = await prisma.classRoom.findFirst({
        where: { id: query.classRoomId, tenantId, isActive: true },
        select: { id: true },
      });
      if (!cr) {
        throw new AppError(404, 'CLASS_ROOM_NOT_FOUND', 'Class not found');
      }
    }

    if (query.studentId) {
      const st = await prisma.student.findFirst({
        where: { id: query.studentId, tenantId, deletedAt: null, isActive: true },
        select: { id: true },
      });
      if (!st) {
        throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
      }
    }

    const where: Prisma.ResultSnapshotWhereInput = {
      tenantId,
      status: ResultSnapshotStatus.PUBLISHED,
      ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
      ...(query.termId ? { termId: query.termId } : {}),
      ...(query.classRoomId ? { classRoomId: query.classRoomId } : {}),
      ...(query.studentId ? { studentId: query.studentId } : {}),
    };

    const q = query.q?.trim();
    if (q) {
      where.AND = [
        {
          OR: [
            { student: { studentCode: { contains: q, mode: 'insensitive' } } },
            { student: { firstName: { contains: q, mode: 'insensitive' } } },
            { student: { lastName: { contains: q, mode: 'insensitive' } } },
            { classRoom: { code: { contains: q, mode: 'insensitive' } } },
            { classRoom: { name: { contains: q, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    if (this.isTeacherOnly(actor)) {
      const courses = await prisma.course.findMany({
        where: {
          tenantId,
          teacherUserId: actor.sub,
          isActive: true,
          ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
        },
        select: { academicYearId: true, classRoomId: true },
      });
      const pairOr = courses
        .filter(c => c.classRoomId)
        .map(c => ({
          academicYearId: c.academicYearId,
          classRoomId: c.classRoomId as string,
        }));
      if (pairOr.length === 0) {
        return {
          items: [],
          pagination: buildPagination(query.page, query.pageSize, 0),
        };
      }
      const teacherScope = { OR: pairOr };
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        teacherScope,
      ];
    }

    let totalItems = 0;
    let snapshots: any[] = [];
    try {
      [totalItems, snapshots] = await prisma.$transaction([
        prisma.resultSnapshot.count({ where }),
        prisma.resultSnapshot.findMany({
          where,
          include: this.resultSnapshotInclude,
          orderBy: [
            { term: { startDate: 'desc' } },
            { student: { lastName: 'asc' } },
            { student: { firstName: 'asc' } },
            { classRoom: { code: 'asc' } },
          ],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
    } catch (err) {
      console.error('Failed to list report cards catalog', err);
      // Return empty result set instead of crashing
      totalItems = 0;
      snapshots = [];
    }

    const items = snapshots.map(snapshot => ({
      id: snapshot.id,
      student: {
        id: snapshot.student.id,
        studentCode: snapshot.student.studentCode,
        firstName: snapshot.student.firstName,
        lastName: snapshot.student.lastName,
      },
      classRoom: {
        id: snapshot.classRoom.id,
        code: snapshot.classRoom.code,
        name: snapshot.classRoom.name,
      },
      academicYear: {
        id: snapshot.academicYear.id,
        name: snapshot.academicYear.name,
      },
      term: {
        id: snapshot.term.id,
        name: snapshot.term.name,
      },
      status: snapshot.status,
    }));

    return {
      items,
      pagination: buildPagination(query.page, query.pageSize, totalItems),
    };
  }

  async getStudentReportCards(
    tenantId: string,
    studentId: string,
    actor: JwtUser,
    query: ReportCardsQueryInput
  ) {
    const student = await prisma.student.findFirst({
      where: { id: studentId, tenantId, deletedAt: null, isActive: true },
      select: { id: true, studentCode: true, firstName: true, lastName: true },
    });
    if (!student) {
      throw new AppError(404, 'STUDENT_NOT_FOUND', 'Student not found');
    }

    const snapshots = await prisma.resultSnapshot.findMany({
      where: {
        tenantId,
        studentId,
        ...(query.termId ? { termId: query.termId } : {}),
        ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
      },
      include: this.resultSnapshotInclude,
      orderBy: [{ term: { startDate: 'desc' } }, { createdAt: 'desc' }],
    });

    if (this.isTeacherOnly(actor) && snapshots.length) {
      const allowedScopes = await prisma.course.findMany({
        where: {
          tenantId,
          teacherUserId: actor.sub,
          isActive: true,
        },
        select: {
          academicYearId: true,
          classRoomId: true,
        },
      });
      const allowed = new Set(
        allowedScopes.map(item => `${item.academicYearId}:${item.classRoomId}`)
      );
      const hasBlockedSnapshot = snapshots.some(
        snapshot => !allowed.has(`${snapshot.academicYearId}:${snapshot.classRoomId}`)
      );
      if (hasBlockedSnapshot) {
        throw new AppError(
          403,
          'REPORT_CARD_FORBIDDEN',
          'You cannot access this student report card'
        );
      }
    }

    return {
      student,
      items: snapshots.map(snapshot => this.mapReportCardSummary(snapshot)),
    };
  }

  async getMyReportCards(tenantId: string, actor: JwtUser, query: ReportCardsQueryInput) {
    const student = await prisma.student.findFirst({
      where: { tenantId, userId: actor.sub, deletedAt: null, isActive: true },
      select: { id: true, studentCode: true, firstName: true, lastName: true },
    });
    if (!student) {
      throw new AppError(403, 'STUDENT_PROFILE_NOT_FOUND', 'Student profile not found');
    }

    const snapshots = await prisma.resultSnapshot.findMany({
      where: {
        tenantId,
        studentId: student.id,
        status: ResultSnapshotStatus.PUBLISHED,
        ...(query.termId ? { termId: query.termId } : {}),
      },
      include: this.resultSnapshotInclude,
      orderBy: [{ term: { startDate: 'desc' } }, { createdAt: 'desc' }],
    });

    return {
      student,
      items: snapshots.map(snapshot => this.mapReportCardSummary(snapshot)),
    };
  }

  async listMyExamSchedule(tenantId: string, actor: JwtUser, query: MyExamScheduleQueryInput) {
    const student = await prisma.student.findFirst({
      where: { tenantId, userId: actor.sub, deletedAt: null, isActive: true },
      select: { id: true },
    });
    if (!student) {
      throw new AppError(403, 'STUDENT_PROFILE_NOT_FOUND', 'Student profile not found');
    }

    const currentYear = await prisma.academicYear.findFirst({
      where: { tenantId, isCurrent: true, isActive: true },
      select: { id: true },
    });

    const enrollmentScope = currentYear ? { academicYearId: currentYear.id } : {};

    const classRows = await prisma.studentEnrollment.findMany({
      where: {
        tenantId,
        studentId: student.id,
        isActive: true,
        ...enrollmentScope,
      },
      select: { classRoomId: true },
      distinct: ['classRoomId'],
    });
    const classIds = classRows.map(r => r.classRoomId).filter(Boolean) as string[];

    if (!classIds.length) {
      return { items: [] };
    }

    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);

    const where: Prisma.ExamWhereInput = {
      tenantId,
      isActive: true,
      classRoomId: { in: classIds },
      ...(currentYear ? { academicYearId: currentYear.id } : {}),
      ...(query.upcomingOnly ? { examDate: { gte: startOfToday } } : {}),
    };

    const items = await prisma.exam.findMany({
      where,
      include: this.examListInclude,
      orderBy: [{ examDate: 'asc' }, { name: 'asc' }],
      take: 200,
    });

    return {
      items: items.map(item => this.mapExamSummary(item)),
    };
  }

  async getParentReportCards(tenantId: string, actor: JwtUser, query: ParentReportCardsQueryInput) {
    const parent = await prisma.parent.findFirst({
      where: { tenantId, userId: actor.sub, deletedAt: null, isActive: true },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        students: {
          where: { deletedAt: null },
          select: { studentId: true },
        },
      },
    });

    if (!parent) {
      throw new AppError(403, 'PARENT_PROFILE_NOT_FOUND', 'Parent profile not found');
    }

    const linkedStudentIds = parent.students.map(link => link.studentId);
    if (query.studentId && !linkedStudentIds.includes(query.studentId)) {
      throw new AppError(
        403,
        'REPORT_CARD_FORBIDDEN',
        'You cannot access this student report card'
      );
    }

    const snapshots = await prisma.resultSnapshot.findMany({
      where: {
        tenantId,
        status: ResultSnapshotStatus.PUBLISHED,
        studentId: query.studentId ?? { in: linkedStudentIds },
        ...(query.termId ? { termId: query.termId } : {}),
      },
      include: this.resultSnapshotInclude,
      orderBy: [{ term: { startDate: 'desc' } }, { createdAt: 'desc' }],
    });

    return {
      parent: { id: parent.id, firstName: parent.firstName, lastName: parent.lastName },
      items: snapshots.map(snapshot => this.mapReportCardSummary(snapshot)),
    };
  }

  async verifyPublishedReportCard(snapshotId: string) {
    if (isMidTermToken(snapshotId)) return this.verifyMidTermReport(snapshotId);

    const snapshot = await prisma.resultSnapshot.findFirst({
      where: {
        id: snapshotId,
        status: ResultSnapshotStatus.PUBLISHED,
      },
      include: this.resultSnapshotInclude,
    });

    if (!snapshot) {
      // Check if snapshot exists but is not published
      const existingSnapshot = await prisma.resultSnapshot.findUnique({
        where: { id: snapshotId },
      });
      if (existingSnapshot) {
        throw new AppError(
          404,
          'REPORT_CARD_NOT_PUBLISHED',
          'This report card has not yet been published. Contact the school for assistance.'
        );
      }
      throw new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found. The QR code may be invalid or expired.');
    }

    const payload = snapshot.payload as unknown as ReportCardPayload;

    return {
      valid: true,
      verificationCode: this.buildVerificationCode(snapshot.id),
      verificationUrl: this.buildVerificationUrl(snapshot.id),
      pdfDownloadUrl: `${env.APP_WEB_URL.replace(/\/$/, '')}/api/report-cards/public/${snapshot.id}/pdf`,
      school: {
        name: payload.school?.displayName ?? payload.schoolName,
        code: payload.school?.registrationNumber ?? payload.school?.code ?? null,
        district: payload.school?.district ?? null,
      },
      student: {
        name: `${snapshot.student.firstName} ${snapshot.student.lastName}`,
        studentCode: snapshot.student.studentCode,
      },
      classRoom: snapshot.classRoom,
      term: snapshot.term,
      academicYear: snapshot.academicYear,
      totals: payload.totals,
      issuedAt: snapshot.publishedAt ?? snapshot.lockedAt,
      message: 'This report card is valid and was published by Smart School Rwanda.',
    };
  }

  /** Mid-term QR code: shows the signed result exactly as printed. */
  private async verifyMidTermReport(token: string) {
    const notFound = () =>
      new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found. The QR code may be invalid or expired.');
    const facts = readMidTermToken(token);
    if (!facts) throw notFound();

    const student = await prisma.student.findUnique({
      where: { id: facts.studentId },
      select: { tenantId: true, firstName: true, lastName: true, studentCode: true },
    });
    if (!student) throw notFound();
    const { tenantId } = student;
    const [term, classRoom, school] = await Promise.all([
      prisma.term.findFirst({
        where: { id: facts.termId, tenantId },
        select: {
          id: true,
          name: true,
          sequence: true,
          startDate: true,
          endDate: true,
          academicYear: { select: { id: true, name: true } },
        },
      }),
      prisma.classRoom.findFirst({
        where: { id: facts.classRoomId, tenantId },
        select: { id: true, code: true, name: true },
      }),
      prisma.school.findFirst({
        where: { tenantId },
        select: { displayName: true, registrationNumber: true, district: true, tenant: { select: { code: true } } },
      }),
    ]);
    if (!term || !classRoom) throw notFound();

    const { academicYear, ...termInfo } = term;
    return {
      valid: true,
      reportKind: 'MID_TERM' as const,
      verificationCode: `SSR-MT-${token.slice(-10).replace(/[^A-Za-z0-9]/g, '').toUpperCase()}`,
      verificationUrl: this.buildVerificationUrl(token),
      pdfDownloadUrl: null,
      school: {
        name: school?.displayName ?? 'Smart School Rwanda',
        code: school?.registrationNumber ?? school?.tenant?.code ?? null,
        district: school?.district ?? null,
      },
      student: { name: `${student.firstName} ${student.lastName}`, studentCode: student.studentCode },
      classRoom,
      term: termInfo,
      academicYear,
      totals: {
        averagePercentage: facts.averagePercentage,
        grade: facts.grade,
        position: facts.position,
        classSize: facts.classSize,
      },
      issuedAt: facts.issuedAt,
      message: 'This mid-term report is valid. It shows progress when it was printed, not final term results.',
    };
  }

  async getPublicReportCardPdf(snapshotId: string) {
    const snapshot = await prisma.resultSnapshot.findFirst({
      where: {
        id: snapshotId,
        status: ResultSnapshotStatus.PUBLISHED,
      },
      include: this.resultSnapshotInclude,
    });

    if (!snapshot) {
      // Check if snapshot exists but is not published
      const existingSnapshot = await prisma.resultSnapshot.findUnique({
        where: { id: snapshotId },
      });
      if (existingSnapshot) {
        throw new AppError(
          404,
          'REPORT_CARD_NOT_PUBLISHED',
          'This report card has not yet been published.'
        );
      }
      throw new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found');
    }

    return {
      fileName: this.buildReportFileName(snapshot),
      buffer: await this.renderSnapshotPdf(snapshot),
    };
  }

  async getAdminReportCardPdf(
    tenantId: string,
    studentId: string,
    actor: JwtUser,
    query: ReportCardsQueryInput,
    context: RequestAuditContext
  ) {
    const snapshot = await prisma.resultSnapshot.findFirst({
      where: {
        tenantId,
        studentId,
        ...(query.termId ? { termId: query.termId } : {}),
      },
      include: this.resultSnapshotInclude,
      orderBy: [{ term: { startDate: 'desc' } }, { createdAt: 'desc' }],
    });

    if (!snapshot) {
      throw new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found');
    }

    if (this.isTeacherOnly(actor)) {
      const allowed = await prisma.course.findFirst({
        where: {
          tenantId,
          teacherUserId: actor.sub,
          academicYearId: snapshot.academicYearId,
          classRoomId: snapshot.classRoomId,
          isActive: true,
        },
        select: { id: true },
      });

      if (!allowed) {
        throw new AppError(403, 'REPORT_CARD_FORBIDDEN', 'You cannot access this report card');
      }
    }

    await this.logReportCardViewed(tenantId, actor.sub, snapshot.id, context);

    return {
      fileName: this.buildReportFileName(snapshot),
      buffer: await this.renderSnapshotPdf(snapshot),
    };
  }

  async getMyReportCardPdf(
    tenantId: string,
    snapshotId: string,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const snapshot = await prisma.resultSnapshot.findFirst({
      where: {
        id: snapshotId,
        tenantId,
        status: ResultSnapshotStatus.PUBLISHED,
        student: { userId: actor.sub },
      },
      include: this.resultSnapshotInclude,
    });

    if (!snapshot) {
      throw new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found');
    }

    await this.logReportCardViewed(tenantId, actor.sub, snapshot.id, context);

    return {
      fileName: this.buildReportFileName(snapshot),
      buffer: await this.renderSnapshotPdf(snapshot),
    };
  }

  async getParentReportCardPdf(
    tenantId: string,
    snapshotId: string,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const parent = await prisma.parent.findFirst({
      where: { tenantId, userId: actor.sub, deletedAt: null, isActive: true },
      select: { id: true },
    });
    if (!parent) {
      throw new AppError(403, 'PARENT_PROFILE_NOT_FOUND', 'Parent profile not found');
    }

    const snapshot = await prisma.resultSnapshot.findFirst({
      where: {
        id: snapshotId,
        tenantId,
        status: ResultSnapshotStatus.PUBLISHED,
        student: {
          parentLinks: {
            some: {
              parentId: parent.id,
              deletedAt: null,
            },
          },
        },
      },
      include: this.resultSnapshotInclude,
    });

    if (!snapshot) {
      throw new AppError(404, 'REPORT_CARD_NOT_FOUND', 'Report card not found');
    }

    await this.logReportCardViewed(tenantId, actor.sub, snapshot.id, context);

    return {
      fileName: this.buildReportFileName(snapshot),
      buffer: await this.renderSnapshotPdf(snapshot),
    };
  }

  private readonly examListInclude = {
    term: { select: { id: true, name: true, sequence: true, academicYearId: true } },
    academicYear: { select: { id: true, name: true } },
    classRoom: { select: { id: true, code: true, name: true } },
    subject: { select: { id: true, code: true, name: true } },
    gradingScheme: { select: { id: true, name: true, version: true } },
    teacherUser: { select: { id: true, firstName: true, lastName: true } },
    _count: { select: { marks: true } },
  } satisfies Prisma.ExamInclude;

  private readonly examDetailInclude = {
    ...this.examListInclude,
    marks: {
      include: {
        student: { select: { id: true, studentCode: true, firstName: true, lastName: true } },
      },
      orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
    },
  } satisfies Prisma.ExamInclude;

  private readonly resultSnapshotInclude = {
    academicYear: { select: { id: true, name: true } },
    term: { select: { id: true, name: true, sequence: true, startDate: true, endDate: true } },
    classRoom: { select: { id: true, code: true, name: true } },
    student: { select: { id: true, studentCode: true, firstName: true, lastName: true } },
    gradingScheme: { select: { id: true, name: true, version: true } },
  } satisfies Prisma.ResultSnapshotInclude;

  private normalizeGradingRules(rules: GradingBand[]) {
    const sorted = [...rules].sort((a, b) => b.max - a.max || b.min - a.min);
    for (let index = 0; index < sorted.length; index += 1) {
      const current = sorted[index];
      const next = sorted[index + 1];
      if (next && next.max >= current.min) {
        throw new AppError(
          400,
          'GRADING_SCHEME_RULES_INVALID',
          'Grade bands overlap. Adjust the score ranges'
        );
      }
    }

    return sorted;
  }

  private async getGradingSchemeForUse(tenantId: string, gradingSchemeId?: string) {
    const scheme = await prisma.gradingScheme.findFirst({
      where: {
        tenantId,
        isActive: true,
        ...(gradingSchemeId ? { id: gradingSchemeId } : { isDefault: true }),
      },
    });

    if (!scheme) {
      throw new AppError(409, 'GRADING_SCHEME_NOT_FOUND', 'Create a grading scheme first');
    }

    return scheme;
  }

  private async getClassStudents(tenantId: string, academicYearId: string, classRoomId: string) {
    const students = await prisma.studentEnrollment.findMany({
      where: {
        tenantId,
        academicYearId,
        classRoomId,
        isActive: true,
        student: {
          deletedAt: null,
          isActive: true,
        },
      },
      select: {
        student: {
          select: {
            id: true,
            studentCode: true,
            firstName: true,
            lastName: true,
            dateOfBirth: true,
          },
        },
      },
      orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
    });

    return students.map(row => row.student);
  }

  private async resolveExamScope(
    tenantId: string,
    input: {
      termId: string;
      classRoomId: string;
      subjectId: string;
    },
    actor: JwtUser,
    fallbackTeacherUserId?: string
  ) {
    const [term, classRoom, subject] = await prisma.$transaction([
      prisma.term.findFirst({
        where: { id: input.termId, tenantId, isActive: true },
        include: { academicYear: { select: { id: true, name: true } } },
      }),
      prisma.classRoom.findFirst({
        where: { id: input.classRoomId, tenantId, isActive: true },
        select: { id: true, code: true, name: true },
      }),
      prisma.subject.findFirst({
        where: { id: input.subjectId, tenantId, isActive: true },
        select: { id: true, code: true, name: true },
      }),
    ]);

    if (!term) {
      throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');
    }
    if (!classRoom) {
      throw new AppError(404, 'CLASS_ROOM_NOT_FOUND', 'Class not found');
    }
    if (!subject) {
      throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found');
    }

    const course = await prisma.course.findFirst({
      where: {
        tenantId,
        academicYearId: term.academicYearId,
        classRoomId: input.classRoomId,
        subjectId: input.subjectId,
        isActive: true,
      },
      orderBy: [{ createdAt: 'asc' }],
      select: { teacherUserId: true },
    });

    if (!course && this.isTeacherOnly(actor)) {
      throw new AppError(
        409,
        'EXAM_SCOPE_COURSE_REQUIRED',
        'Create the course before managing an exam for this class and subject'
      );
    }

    const teacherUserId = course?.teacherUserId ?? fallbackTeacherUserId ?? actor.sub;
    this.ensureCanManageTeacherOwnedEntity(teacherUserId, actor);

    return {
      term,
      classRoom,
      subject,
      teacherUserId,
    };
  }

  private async getExamForRead(tenantId: string, examId: string, actor: JwtUser) {
    const exam = await prisma.exam.findFirst({
      where: { id: examId, tenantId, isActive: true },
      include: this.examDetailInclude,
    });
    if (!exam) {
      throw new AppError(404, 'EXAM_NOT_FOUND', 'Exam not found');
    }

    if (this.isTeacherOnly(actor)) {
      this.ensureCanManageTeacherOwnedEntity(exam.teacherUserId, actor);
    }

    return exam;
  }

  private async getExamForManage(tenantId: string, examId: string, actor: JwtUser) {
    const exam = await this.getExamForRead(tenantId, examId, actor);
    this.ensureCanManageTeacherOwnedEntity(exam.teacherUserId, actor);
    return exam;
  }

  private async getResultScope(tenantId: string, termId: string, classRoomId: string) {
    const [term, classRoom, school] = await prisma.$transaction([
      prisma.term.findFirst({
        where: { id: termId, tenantId, isActive: true },
        include: { academicYear: { select: { id: true, name: true } } },
      }),
      prisma.classRoom.findFirst({
        where: { id: classRoomId, tenantId, isActive: true },
        select: { id: true, code: true, name: true },
      }),
      prisma.school.findFirst({
        where: { tenantId },
        select: {
          displayName: true,
          registrationNumber: true,
          email: true,
          phone: true,
          district: true,
          country: true,
          headTeacherName: true,
          adminCountryCode: true,
          logoUrl: true,
          tenant: {
            select: {
              code: true,
            },
          },
        },
      }),
    ]);

    if (!term) {
      throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');
    }
    if (!classRoom) {
      throw new AppError(404, 'CLASS_ROOM_NOT_FOUND', 'Class not found');
    }

    return {
      term: { id: term.id, name: term.name },
      academicYear: term.academicYear,
      classRoom,
      school: {
        displayName: school?.displayName ?? 'Smart School Rwanda',
        code: school?.tenant?.code ?? null,
        registrationNumber: school?.registrationNumber ?? null,
        email: school?.email ?? null,
        phone: school?.phone ?? null,
        district: school?.district ?? null,
        country: schoolCountryName(school),
        headTeacherName: school?.headTeacherName ?? null,
        logoUrl: school?.logoUrl ?? null,
      },
      schoolName: school?.displayName ?? 'Smart School Rwanda',
    };
  }

  private async ensureResultsUnlocked(tenantId: string, termId: string, classRoomId: string) {
    const existing = await prisma.resultSnapshot.findFirst({
      where: { tenantId, termId, classRoomId },
      select: { id: true },
    });

    if (existing) {
      throw new AppError(
        409,
        'RESULTS_LOCKED',
        'Results are locked for this term and class. Unlock them before editing marks'
      );
    }
  }

  private resolveBand(rules: GradingBand[], percentage: number) {
    const band = rules.find(item => percentage >= item.min && percentage <= item.max);
    return {
      grade: band?.grade ?? 'N/A',
      remark: band?.remark ?? 'No remark',
    };
  }

  private isExamMarkComplete(
    mark: { marksObtained: number | null; status: MarkStatus } | undefined
  ): boolean {
    if (!mark) {
      return false;
    }
    if (mark.status === MarkStatus.PRESENT) {
      return mark.marksObtained != null;
    }
    if (mark.status === MarkStatus.ABSENT || mark.status === MarkStatus.EXCUSED) {
      return mark.marksObtained == null;
    }
    return false;
  }

  private async getConductGradesForScope(
    tenantId: string,
    academicYearId: string,
    termId: string,
    classRoomId: string,
    studentIds?: string[]
  ): Promise<Map<string, { grade: string; remark?: string | null }>> {
    const ids =
      studentIds && studentIds.length > 0
        ? studentIds
        : (await this.getClassStudents(tenantId, academicYearId, classRoomId)).map(s => s.id);
    return loadTermConductDisplayMap({
      tenantId,
      academicYearId,
      termId,
      classRoomId,
      studentIds: ids,
    });
  }

  /** Teachers with conduct access must teach the class; admins bypass. */
  private async ensureConductClassTeachAccess(
    tenantId: string,
    academicYearId: string,
    classRoomId: string,
    actor: JwtUser
  ) {
    const roles = actor.roles ?? [];
    if (roles.includes('SUPER_ADMIN') || roles.includes('SCHOOL_ADMIN')) {
      return;
    }
    const perms = new Set(actor.permissions ?? []);
    if (perms.has(PERMISSIONS.RESULTS_LOCK)) {
      return;
    }
    if (!perms.has(PERMISSIONS.CONDUCT_MANAGE)) {
      throw new AppError(403, 'RESULTS_FORBIDDEN', 'Insufficient permissions');
    }
    const course = await prisma.course.findFirst({
      where: {
        tenantId,
        academicYearId,
        classRoomId,
        teacherUserId: actor.sub,
        isActive: true,
      },
      select: { id: true },
    });
    if (!course) {
      throw new AppError(
        403,
        'CONDUCT_CLASS_FORBIDDEN',
        'You are not assigned to teach this class for this academic year'
      );
    }
  }

  private buildStudentSnapshot(params: {
    schoolName: string;
    school: {
      displayName: string;
      code: string | null;
      registrationNumber: string | null;
      email: string | null;
      phone: string | null;
      district: string | null;
      country: string | null;
      headTeacherName?: string | null;
      logoUrl?: string | null;
    };
    academicYear: { id: string; name: string };
    term: { id: string; name: string };
    classRoom: { id: string; code: string; name: string };
    student: {
      id: string;
      studentCode: string;
      firstName: string;
      lastName: string;
      dateOfBirth?: Date | null;
    };
    exams: Array<any>;
    gradingScheme: { id: string; name: string; version: number; rules: Prisma.JsonValue };
    policyBySubjectId: Map<
      string,
      { continuousWeight: number; examWeight: number; passMark: number }
    >;
    conduct?: { grade: string; remark?: string | null };
  }) {
    const rules = params.gradingScheme.rules as unknown as GradingBand[];
    const defaultPolicy = { continuousWeight: 40, examWeight: 60, passMark: 50 };

    const examsBySubject = new Map<string, any[]>();
    for (const exam of params.exams) {
      if (!examsBySubject.has(exam.subjectId)) {
        examsBySubject.set(exam.subjectId, []);
      }
      examsBySubject.get(exam.subjectId)!.push(exam);
    }

    // NOTE: legacy weighted helpers removed — canonical total is CAT+EXAM
    // raw-sum percentage via computeSubjectScore (Revision #27).

    const subjects: ReportCardPayload['subjects'] = [];
    let totalMarksObtained = 0;
    let totalMarksPossible = 0;

    for (const [, subjectExams] of examsBySubject) {
      subjectExams.sort((a, b) => a.name.localeCompare(b.name));
      const subjectId = subjectExams[0].subjectId as string;
      const policy = params.policyBySubjectId.get(subjectId) ?? defaultPolicy;
      const caExams = subjectExams.filter(e => e.examType === 'CAT');
      const termExams = subjectExams.filter(e => e.examType === 'EXAM');

      // OFFICIAL FORMULA (Rev #27): Total = CAT + EXAM raw-sum percentage.
      const toEntry = (exam: any) => {
        const m = exam.marks.find((item: any) => item.studentId === params.student.id);
        if (!m || m.status !== MarkStatus.PRESENT || m.marksObtained == null) {
          return { obtained: null, max: exam.totalMarks, present: false as const };
        }
        return { obtained: m.marksObtained, max: exam.totalMarks, present: true as const };
      };
      const score = computeSubjectScore({
        cat: caExams.map(toEntry),
        exam: termExams.map(toEntry),
      });
      const continuousAssessmentPercent = score.testPercent ?? 0;
      const examPercent = score.examPercent ?? 0;
      const finalPercent = score.total;
      const passMark = policy.passMark;
      const decision: 'PASS' | 'FAIL' = finalPercent >= passMark ? 'PASS' : 'FAIL';
      const band = this.resolveBand(rules, finalPercent);

      const examLines: ReportCardPayload['subjects'][number]['exams'] = [];
      for (const exam of subjectExams) {
        const m = exam.marks.find((item: any) => item.studentId === params.student.id);
        const marksObtained = m?.marksObtained ?? null;
        const status = (m?.status ?? MarkStatus.PRESENT) as MarkStatus;
        const pct =
          status === MarkStatus.PRESENT && marksObtained != null && exam.totalMarks > 0
            ? (marksObtained / exam.totalMarks) * 100
            : 0;
        examLines.push({
          examId: exam.id,
          name: exam.name,
          examType: exam.examType ?? 'EXAM',
          marksObtained,
          status,
          totalMarks: exam.totalMarks,
          percentage: Number(pct.toFixed(2)),
          weight: exam.weight,
        });
      }

      totalMarksObtained += finalPercent;
      totalMarksPossible += 100;

      subjects.push({
        subjectId,
        subjectName: subjectExams[0].subject.name,
        averagePercentage: Number(finalPercent.toFixed(2)),
        continuousAssessmentPercent: Number(continuousAssessmentPercent.toFixed(2)),
        examPercent: Number(examPercent.toFixed(2)),
        finalPercent: Number(finalPercent.toFixed(2)),
        passMark,
        decision,
        grade: band.grade,
        remark: band.remark,
        exams: examLines,
      });
    }

    subjects.sort((a, b) => a.subjectName.localeCompare(b.subjectName));

    const averagePercentage = subjects.length ? totalMarksObtained / subjects.length : 0;
    const overallBand = this.resolveBand(rules, averagePercentage);
    const teacherNames = Array.from(
      new Set(
        params.exams
          .map(exam => {
            const firstName = exam.teacherUser?.firstName ?? '';
            const lastName = exam.teacherUser?.lastName ?? '';
            return `${firstName} ${lastName}`.trim();
          })
          .filter(Boolean)
      )
    );

    return {
      studentId: params.student.id,
      payload: {
        schoolName: params.schoolName,
        school: params.school,
        academicYear: params.academicYear,
        term: params.term,
        classRoom: params.classRoom,
        student: {
          id: params.student.id,
          studentCode: params.student.studentCode,
          firstName: params.student.firstName,
          lastName: params.student.lastName,
          dateOfBirth: params.student.dateOfBirth ? params.student.dateOfBirth.toISOString() : null,
        },
        gradingScheme: {
          id: params.gradingScheme.id,
          name: params.gradingScheme.name,
          version: params.gradingScheme.version,
          rules,
        },
        metadata: {
          teacherComment: this.buildTeacherComment(
            Number(averagePercentage.toFixed(2)),
            overallBand.remark
          ),
          classTeacherName: teacherNames[0] ?? null,
          generatedAt: new Date().toISOString(),
        },
        conduct: params.conduct,
        subjects,
        totals: {
          totalMarksObtained,
          totalMarksPossible,
          averagePercentage: Number(averagePercentage.toFixed(2)),
          grade: overallBand.grade,
          remark: overallBand.remark,
          position: 0,
          classSize: 0,
        },
      } satisfies ReportCardPayload,
    };
  }

  private buildYearlyStudentSnapshot(params: {
    schoolName: string;
    school: {
      displayName: string;
      code: string | null;
      registrationNumber: string | null;
      email: string | null;
      phone: string | null;
      district: string | null;
      country: string | null;
      headTeacherName?: string | null;
      logoUrl?: string | null;
    };
    academicYear: { id: string; name: string };
    term: { id: string; name: string };
    classRoom: { id: string; code: string; name: string };
    student: {
      id: string;
      studentCode: string;
      firstName: string;
      lastName: string;
      dateOfBirth?: Date | null;
    };
    teachingTerms: Array<{ termId: string; termName: string; exams: ExamForTermRollup[] }>;
    gradingScheme: { id: string; name: string; version: number; rules: Prisma.JsonValue };
    policyByTermAndSubject: Map<
      string,
      { continuousWeight: number; examWeight: number; passMark: number }
    >;
    conduct?: { grade: string; remark?: string | null };
  }) {
    const rules = params.gradingScheme.rules as unknown as GradingBand[];
    const defaultPolicy = { continuousWeight: 40, examWeight: 60, passMark: 50 };

    const unionSubjectIds = new Set<string>();
    const subjectNameById = new Map<string, string>();
    for (const tt of params.teachingTerms) {
      for (const e of tt.exams) {
        unionSubjectIds.add(e.subjectId);
        subjectNameById.set(e.subjectId, e.subject?.name ?? '');
      }
    }

    const { subjects, yearlyReport } = buildYearlyReportCardSubjects({
      unionSubjectIds: [...unionSubjectIds],
      subjectNameById,
      teachingTerms: params.teachingTerms,
      studentId: params.student.id,
      policyByTermAndSubject: params.policyByTermAndSubject,
      defaultPolicy,
      gradingRules: rules,
    });

    const avg = subjects.length
      ? subjects.reduce((s, x) => s + (x.yearlyAveragePercent ?? 0), 0) / subjects.length
      : 0;
    const overallBand = this.resolveBand(rules, avg);

    const teacherNames = Array.from(
      new Set(
        params.teachingTerms
          .flatMap(tt => tt.exams)
          .map(exam => {
            const firstName = exam.teacherUser?.firstName ?? '';
            const lastName = exam.teacherUser?.lastName ?? '';
            return `${firstName} ${lastName}`.trim();
          })
          .filter(Boolean)
      )
    );

    return {
      studentId: params.student.id,
      payload: {
        schoolName: params.schoolName,
        school: params.school,
        academicYear: params.academicYear,
        term: params.term,
        classRoom: params.classRoom,
        student: {
          id: params.student.id,
          studentCode: params.student.studentCode,
          firstName: params.student.firstName,
          lastName: params.student.lastName,
          dateOfBirth: params.student.dateOfBirth ? params.student.dateOfBirth.toISOString() : null,
        },
        gradingScheme: {
          id: params.gradingScheme.id,
          name: params.gradingScheme.name,
          version: params.gradingScheme.version,
          rules,
        },
        metadata: {
          teacherComment:
            avg >= 70
              ? 'Solid year overall. Year grade = average of term finals; raw total = sum of CA+Exam marks across three terms.'
              : 'Year-end review recommended. Compare term averages and raw totals.',
          classTeacherName: teacherNames[0] ?? null,
          generatedAt: new Date().toISOString(),
        },
        conduct: params.conduct,
        yearlyReport,
        subjects,
        totals: {
          totalMarksObtained: subjects.reduce((s, x) => s + (x.yearlyAveragePercent ?? 0), 0),
          totalMarksPossible: subjects.length * 100,
          averagePercentage: Number(avg.toFixed(2)),
          grade: overallBand.grade,
          remark: overallBand.remark,
          position: 0,
          classSize: 0,
        },
      } satisfies ReportCardPayload,
    };
  }

  private buildReportFileName(snapshot: any) {
    return `${snapshot.student.studentCode}-${snapshot.term.name.replace(/\s+/g, '-')}-report-card.pdf`;
  }

  private buildVerificationCode(snapshotId: string) {
    return `SSR-${snapshotId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  }

  private buildVerificationUrl(snapshotId: string) {
    return `${env.APP_WEB_URL.replace(/\/$/, '')}/verify/report-cards/${snapshotId}`;
  }

  private buildPayloadWithVerification(payload: ReportCardPayload, snapshotId: string): ReportCardPayload {
    return {
      ...payload,
      verificationUrl: this.buildVerificationUrl(snapshotId),
    };
  }

  /**
   * Mid-term report cards (template sheet "Mid Term Report"): a progress report built
   * live from the marks entered so far this term. Nothing is locked or stored; exams
   * with no marks yet are left out, so they do not pull averages down.
   */
  async getMidTermReportCardsPdf(tenantId: string, actor: JwtUser, query: MidTermReportQueryInput) {
    const scope = await this.getResultScope(tenantId, query.termId, query.classRoomId);
    const term = await prisma.term.findFirst({
      where: { id: query.termId, tenantId },
      select: { name: true, sequence: true, startDate: true, endDate: true },
    });
    if (!term) throw new AppError(404, 'TERM_NOT_FOUND', 'Term not found');
    if (isYearlyAggregationTerm(term)) {
      throw new AppError(400, 'MID_TERM_NOT_FOR_YEARLY', 'Pick Term 1, 2 or 3 for a mid-term report');
    }

    if (this.isTeacherOnly(actor)) {
      const teaches = await prisma.course.findFirst({
        where: {
          tenantId,
          teacherUserId: actor.sub,
          academicYearId: scope.academicYear.id,
          classRoomId: query.classRoomId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!teaches) {
        throw new AppError(403, 'REPORT_CARD_FORBIDDEN', 'You can only print reports for a class you teach');
      }
    }

    const upToEnd = query.upTo ? new Date(`${query.upTo}T23:59:59.999Z`) : null;
    const exams = (
      await prisma.exam.findMany({
        where: {
          tenantId,
          termId: query.termId,
          classRoomId: query.classRoomId,
          isActive: true,
          ...(upToEnd ? { OR: [{ examDate: null }, { examDate: { lte: upToEnd } }] } : {}),
        },
        include: {
          subject: { select: { id: true, name: true, code: true } },
          teacherUser: { select: { firstName: true, lastName: true } },
          marks: { select: { studentId: true, marksObtained: true, status: true } },
        },
        orderBy: [{ subject: { name: 'asc' } }, { name: 'asc' }],
      })
    ).filter(exam => exam.marks.some(m => m.marksObtained != null || m.status !== MarkStatus.PRESENT));
    if (!exams.length) {
      throw new AppError(409, 'MID_TERM_NO_MARKS', 'No marks have been entered for this class and term yet');
    }

    let students = await this.getClassStudents(tenantId, scope.academicYear.id, query.classRoomId);
    if (!students.length) {
      throw new AppError(409, 'RESULTS_NO_STUDENTS', 'No active students found in this class and academic year');
    }

    const [gradingScheme, policies, conductByStudentId] = await Promise.all([
      this.getGradingSchemeForUse(tenantId),
      prisma.subjectAssessmentPolicy.findMany({
        where: {
          tenantId,
          termId: query.termId,
          classRoomId: query.classRoomId,
          subjectId: { in: [...new Set(exams.map(e => e.subjectId))] },
        },
      }),
      this.getConductGradesForScope(
        tenantId,
        scope.academicYear.id,
        query.termId,
        query.classRoomId,
        students.map(s => s.id)
      ),
    ]);
    const policyBySubjectId = new Map(policies.map(p => [p.subjectId, p]));

    const drafts = students.map(student =>
      this.buildStudentSnapshot({
        schoolName: scope.schoolName,
        school: scope.school,
        academicYear: scope.academicYear,
        term: scope.term,
        classRoom: scope.classRoom,
        student,
        exams,
        gradingScheme,
        policyBySubjectId,
        conduct: conductByStudentId.get(student.id),
      })
    );

    // Mid-term: a subject the student has no mark in yet shows "-" and is left out of
    // the average and the rankings (instead of counting as 0%).
    const rules = gradingScheme.rules as unknown as GradingBand[];
    const unmarked = new Map<string, Set<string>>();
    for (const d of drafts) {
      const missing = new Set(
        d.payload.subjects
          .filter(s => !s.exams.some(e => e.marksObtained != null || (e.status && e.status !== MarkStatus.PRESENT)))
          .map(s => s.subjectId!)
      );
      unmarked.set(d.studentId, missing);
      const marked = d.payload.subjects.filter(s => !missing.has(s.subjectId!));
      for (const s of d.payload.subjects) {
        if (missing.has(s.subjectId!)) {
          s.grade = '';
          s.remark = '';
        }
      }
      if (!marked.length) {
        d.payload.totals = { ...d.payload.totals, averagePercentage: Number.NaN, grade: '', remark: '' };
        d.payload.metadata = { ...d.payload.metadata, teacherComment: 'No marks entered yet.' };
        continue;
      }
      const average = Number(
        (marked.reduce((acc, s) => acc + (s.finalPercent ?? s.averagePercentage), 0) / marked.length).toFixed(2)
      );
      const band = this.resolveBand(rules, average);
      d.payload.totals = {
        ...d.payload.totals,
        totalMarksObtained: marked.reduce((acc, s) => acc + (s.finalPercent ?? s.averagePercentage), 0),
        totalMarksPossible: marked.length * 100,
        averagePercentage: average,
        grade: band.grade,
        remark: band.remark,
      };
      d.payload.metadata = { ...d.payload.metadata, teacherComment: this.buildTeacherComment(average, band.remark) };
    }

    // Ranks with ties sharing a place (two students on 80% are both 1st, the next is 3rd).
    const rankOf = (score: number, all: number[]) => all.filter(other => other > score).length + 1;
    const averages = drafts.map(d => d.payload.totals.averagePercentage).filter(Number.isFinite);
    const subjectScores = new Map<string, number[]>();
    for (const d of drafts) {
      for (const subject of d.payload.subjects) {
        if (unmarked.get(d.studentId)?.has(subject.subjectId!)) continue;
        const list = subjectScores.get(subject.subjectId!) ?? [];
        list.push(subject.finalPercent ?? subject.averagePercentage);
        subjectScores.set(subject.subjectId!, list);
      }
    }

    // Lates and absences from the start of the term to the cut-off day (or the end of term).
    const attendanceEnd = upToEnd && upToEnd < term.endDate ? upToEnd : term.endDate;
    const attendance = await prisma.attendanceRecord.groupBy({
      by: ['studentId', 'status'],
      where: {
        tenantId,
        studentId: { in: students.map(s => s.id) },
        status: { in: ['LATE', 'ABSENT'] },
        attendanceDate: { gte: term.startDate, lte: attendanceEnd },
      },
      _count: { _all: true },
    });
    const attendanceCount = (studentId: string, status: 'LATE' | 'ABSENT') =>
      attendance.find(a => a.studentId === studentId && a.status === status)?._count._all ?? 0;

    const classRoom = await prisma.classRoom.findFirst({
      where: { id: query.classRoomId, tenantId },
      select: { gradeLevel: { select: { name: true, levelGroup: { select: { name: true } } } } },
    });
    const option = classRoom?.gradeLevel?.levelGroup?.name ?? classRoom?.gradeLevel?.name ?? null;

    const selected = query.studentId ? drafts.filter(d => d.studentId === query.studentId) : drafts;
    if (!selected.length) {
      throw new AppError(404, 'STUDENT_NOT_IN_CLASS', 'This student is not in the selected class');
    }
    selected.sort((a, b) =>
      `${a.payload.student.lastName} ${a.payload.student.firstName}`.localeCompare(
        `${b.payload.student.lastName} ${b.payload.student.firstName}`
      )
    );

    const payloads: ReportCardPayload[] = selected.map(d => ({
      ...d.payload,
      reportKind: 'MID_TERM',
      totals: {
        ...d.payload.totals,
        position: Number.isFinite(d.payload.totals.averagePercentage)
          ? rankOf(d.payload.totals.averagePercentage, averages)
          : 0,
        classSize: drafts.length,
      },
      template: {
        option,
        attendance: { lates: attendanceCount(d.studentId, 'LATE'), absences: attendanceCount(d.studentId, 'ABSENT') },
        subjectRanks: Object.fromEntries(
          d.payload.subjects.filter(s => !unmarked.get(d.studentId)?.has(s.subjectId!)).map(s => [
            s.subjectId!,
            rankOf(s.finalPercent ?? s.averagePercentage, subjectScores.get(s.subjectId!) ?? []),
          ])
        ),
      },
    }));

    const termSlug = scope.term.name.replace(/\s+/g, '-');
    const fileName =
      payloads.length === 1
        ? `${payloads[0].student.studentCode}-${termSlug}-mid-term-report.pdf`
        : `${scope.classRoom.code}-${termSlug}-mid-term-reports.pdf`;
    const issuedAt = new Date();
    const printable = payloads.map((payload, i) => ({
      ...payload,
      verificationUrl: this.buildVerificationUrl(
        createMidTermToken({
          studentId: selected[i].studentId,
          termId: query.termId,
          classRoomId: query.classRoomId,
          issuedAt,
          averagePercentage: Number.isFinite(payload.totals.averagePercentage)
            ? payload.totals.averagePercentage
            : null,
          position: payload.totals.position,
          classSize: payload.totals.classSize,
          grade: payload.totals.grade,
        })
      ),
    }));
    return { fileName, buffer: await buildReportCardsPdfBuffer(printable) };
  }

  /** Report card PDF in the official template layout (term or annual). */
  private async renderSnapshotPdf(snapshot: {
    id: string;
    tenantId: string;
    academicYearId: string;
    termId: string;
    classRoomId: string;
    studentId: string;
    payload: Prisma.JsonValue;
    term: { sequence: number; name: string; startDate: Date; endDate: Date };
  }) {
    const payload = this.buildPayloadWithVerification(
      snapshot.payload as unknown as ReportCardPayload,
      snapshot.id
    );
    try {
      payload.template = await this.buildReportTemplateData(snapshot, payload);
    } catch (error) {
      // The card still renders; only the extra template details are missing.
      console.error('[report-card] could not load template details', error);
    }
    // The country heading follows the school's registration, also on cards locked earlier.
    const school = await prisma.school.findUnique({
      where: { tenantId: snapshot.tenantId },
      select: { country: true, adminCountryCode: true, headTeacherName: true },
    });
    if (school) {
      payload.school = {
        ...payload.school,
        country: schoolCountryName(school),
        headTeacherName: school.headTeacherName ?? payload.school?.headTeacherName ?? null,
      };
    }
    return buildReportCardPdfBuffer(payload);
  }

  /**
   * Facts the template shows that the locked snapshot does not store: subject ranks,
   * lates/absences, the class option (level), core subjects, and for the annual report
   * each term's position, conduct and teacher comment. Read at download time so
   * report cards locked before this layout existed show them too.
   */
  private async buildReportTemplateData(
    snapshot: {
      tenantId: string;
      academicYearId: string;
      termId: string;
      classRoomId: string;
      studentId: string;
      term: { sequence: number; name: string; startDate: Date; endDate: Date };
    },
    payload: ReportCardPayload
  ): Promise<ReportCardTemplateData> {
    const { tenantId } = snapshot;
    const yearly = payload.yearlyReport?.layout === 'three_terms' || isYearlyAggregationTerm(snapshot.term);
    const subjectIds = payload.subjects.map(s => s.subjectId).filter((id): id is string => Boolean(id));
    const subjectNames = payload.subjects.map(s => s.subjectName);

    const [classRoom, coreSubjects] = await Promise.all([
      prisma.classRoom.findFirst({
        where: { id: snapshot.classRoomId, tenantId },
        select: { gradeLevel: { select: { name: true, levelGroup: { select: { name: true } } } } },
      }),
      prisma.subject.findMany({
        where: {
          tenantId,
          isCore: true,
          OR: [{ id: { in: subjectIds } }, { name: { in: subjectNames } }],
        },
        select: { id: true, name: true },
      }),
    ]);

    const data: ReportCardTemplateData = {
      option: classRoom?.gradeLevel?.levelGroup?.name ?? classRoom?.gradeLevel?.name ?? null,
      coreSubjectKeys: coreSubjects.flatMap(s => [s.id, s.name]),
    };

    if (yearly) {
      const termSnapshots = await prisma.resultSnapshot.findMany({
        where: {
          tenantId,
          academicYearId: snapshot.academicYearId,
          classRoomId: snapshot.classRoomId,
          studentId: snapshot.studentId,
          term: { sequence: { gte: 1, lte: 3 } },
        },
        select: { payload: true, term: { select: { sequence: true } } },
      });
      data.terms = termSnapshots.map(item => {
        const p = item.payload as unknown as ReportCardPayload;
        return {
          sequence: item.term.sequence,
          position: p.totals?.position ?? null,
          classSize: p.totals?.classSize ?? null,
          conduct: p.conduct?.grade ?? null,
          observation: p.metadata?.teacherComment || p.totals?.remark || null,
        };
      });
      data.logo = await this.fetchLogo(payload.school?.logoUrl);
      return data;
    }

    // Term report: rank in each subject across the class, and attendance in the term.
    const [classSnapshots, lates, absences] = await Promise.all([
      prisma.resultSnapshot.findMany({
        where: { tenantId, termId: snapshot.termId, classRoomId: snapshot.classRoomId },
        select: { studentId: true, payload: true },
      }),
      prisma.attendanceRecord.count({
        where: {
          tenantId,
          studentId: snapshot.studentId,
          status: 'LATE',
          attendanceDate: { gte: snapshot.term.startDate, lte: snapshot.term.endDate },
        },
      }),
      prisma.attendanceRecord.count({
        where: {
          tenantId,
          studentId: snapshot.studentId,
          status: 'ABSENT',
          attendanceDate: { gte: snapshot.term.startDate, lte: snapshot.term.endDate },
        },
      }),
    ]);
    data.attendance = { lates, absences };

    const subjectScore = (s: ReportCardPayload['subjects'][number]) => s.finalPercent ?? s.averagePercentage;
    const ranks: Record<string, number> = {};
    for (const subject of payload.subjects) {
      const key = subject.subjectId ?? subject.subjectName;
      const mine = subjectScore(subject);
      if (mine == null || !Number.isFinite(mine)) continue;
      let better = 0;
      for (const other of classSnapshots) {
        if (other.studentId === snapshot.studentId) continue;
        const otherSubject = (other.payload as unknown as ReportCardPayload).subjects?.find(s =>
          subject.subjectId ? s.subjectId === subject.subjectId : s.subjectName === subject.subjectName
        );
        const score = otherSubject ? subjectScore(otherSubject) : null;
        if (score != null && score > mine) better += 1;
      }
      ranks[key] = better + 1;
    }
    data.subjectRanks = ranks;
    return data;
  }

  /** School logo for the annual report header; PNG or JPEG only (what PDFKit can draw). */
  private async fetchLogo(url?: string | null): Promise<Buffer | null> {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) return null;
      const type = response.headers.get('content-type') ?? '';
      if (!/image\/(png|jpe?g)/i.test(type)) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      return bytes.length <= 3 * 1024 * 1024 ? bytes : null;
    } catch {
      return null;
    }
  }

  private async logReportCardViewed(
    tenantId: string,
    actorUserId: string,
    snapshotId: string,
    context: RequestAuditContext
  ) {
    await this.auditService.log({
      tenantId,
      actorUserId,
      event: AUDIT_EVENT.REPORT_CARD_VIEWED,
      entity: 'ResultSnapshot',
      entityId: snapshotId,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });
  }

  private mapGradingScheme(scheme: any) {
    return {
      id: scheme.id,
      name: scheme.name,
      version: scheme.version,
      description: scheme.description,
      rules: scheme.rules,
      isDefault: scheme.isDefault,
      isActive: scheme.isActive,
      createdAt: scheme.createdAt,
      updatedAt: scheme.updatedAt,
    };
  }

  private mapExamSummary(exam: any) {
    return {
      id: exam.id,
      name: exam.name,
      description: exam.description,
      examType: exam.examType ?? 'EXAM',
      totalMarks: exam.totalMarks,
      weight: exam.weight,
      examDate: exam.examDate,
      createdAt: exam.createdAt,
      updatedAt: exam.updatedAt,
      marksEnteredCount: exam._count?.marks ?? exam.marks?.length ?? 0,
      term: exam.term,
      academicYear: exam.academicYear,
      classRoom: exam.classRoom,
      subject: exam.subject,
      gradingScheme: exam.gradingScheme,
      teacherUser: exam.teacherUser,
    };
  }

  private mapReportCardSummary(snapshot: any) {
    const payload = snapshot.payload as unknown as ReportCardPayload;
    return {
      id: snapshot.id,
      status: snapshot.status,
      lockedAt: snapshot.lockedAt,
      publishedAt: snapshot.publishedAt,
      student: snapshot.student,
      classRoom: snapshot.classRoom,
      term: snapshot.term,
      academicYear: snapshot.academicYear,
      gradingScheme: snapshot.gradingScheme,
      totals: payload.totals,
      subjects: payload.subjects.map(subject => ({
        subjectId: subject.subjectId,
        subjectName: subject.subjectName,
        averagePercentage: subject.averagePercentage,
        grade: subject.grade,
        remark: subject.remark,
      })),
    };
  }

  private buildTeacherComment(averagePercentage: number, defaultRemark: string) {
    if (averagePercentage >= 85) {
      return 'Excellent progress. Keep the same focus and consistency.';
    }
    if (averagePercentage >= 70) {
      return 'Good progress. Continue practicing to move to the next level.';
    }
    if (averagePercentage >= 55) {
      return 'Fair progress. More revision and steady practice are needed.';
    }
    return defaultRemark || 'Support is needed with regular practice and close follow-up.';
  }

  private handleUniqueError(error: unknown, message: string) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(409, 'UNIQUE_CONSTRAINT_VIOLATION', message);
    }
  }

  private handlePrismaError(error: unknown, context: string) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      switch (error.code) {
        case 'P2003':
          throw new AppError(
            400,
            'INVALID_REFERENCE',
            `Invalid ${context}: referenced record does not exist`
          );
        case 'P2005':
          throw new AppError(400, 'INVALID_FIELD', `Invalid field value in ${context}`);
        case 'P2006':
          throw new AppError(400, 'INVALID_VALUE', `Invalid value in ${context}`);
        case 'P2014':
          throw new AppError(
            400,
            'RELATION_CONSTRAINT',
            `Required relationship not established in ${context}`
          );
        case 'P2025':
          throw new AppError(404, 'RECORD_NOT_FOUND', `Record not found during ${context}`);
        default:
          throw new AppError(500, 'DATABASE_ERROR', `Database error during ${context}`);
      }
    }
    if (error instanceof Prisma.PrismaClientInitializationError) {
      throw new AppError(503, 'DATABASE_UNAVAILABLE', 'Database connection failed');
    }
    if (error instanceof Prisma.PrismaClientRustPanicError) {
      throw new AppError(503, 'DATABASE_PANIC', 'Database connection error');
    }
    throw error;
  }

  private ensureAdmin(actor: JwtUser) {
    const roles = actor.roles ?? [];
    if (roles.includes('SUPER_ADMIN') || roles.includes('SCHOOL_ADMIN')) {
      return;
    }
    throw new AppError(403, 'RESULTS_FORBIDDEN', 'Only administrators can perform this action');
  }

  private ensureCanManageTeacherOwnedEntity(teacherUserId: string, actor: JwtUser) {
    const roles = actor.roles ?? [];
    if (roles.includes('SUPER_ADMIN') || roles.includes('SCHOOL_ADMIN')) {
      return;
    }
    if (roles.includes('TEACHER') && actor.sub === teacherUserId) {
      return;
    }
    throw new AppError(403, 'EXAM_FORBIDDEN', 'You cannot manage this exam');
  }

  private isTeacherOnly(actor: JwtUser) {
    const roles = actor.roles ?? [];
    return (
      roles.includes('TEACHER') &&
      !roles.includes('SUPER_ADMIN') &&
      !roles.includes('SCHOOL_ADMIN')
    );
  }
}
