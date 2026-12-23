import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { CreateStudentShareDto } from './dto/create-student-share.dto';
import { getStudentBalances } from '../common/utils/student-balance';
import type { Prisma } from '@prisma/generated/client';
import crypto from 'crypto';

// 공유 뷰에 노출할 최근 세션 수 (docs/schema-redesign.md §6-11)
const SHARE_RECENT_SESSIONS = 20;

// 공유 뷰의 레슨 한 쪽: 누적 수업이 SESSIONS 개에 닿을 때까지, 최대 LESSONS 개. 레슨은 쪼개지 않는다
const SHARE_PAGE_SESSIONS = 20;
const SHARE_PAGE_LESSONS = 10;

const SHARED_SESSION_SELECT = {
  uuid: true,
  sessionAt: true,
  duration: true,
  notes: true,
  status: true,
  type: true,
  feedback: {
    where: { deletedAt: null },
    select: { notes: true },
  },
  sessionMediaFiles: {
    orderBy: { createdAt: 'asc' },
    select: {
      mediaFile: {
        select: { uuid: true, url: true, type: true, fileName: true },
      },
    },
  },
} satisfies Prisma.SessionSelect;

function generateShareId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const length = 8;
  const bytes = crypto.randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

@Injectable()
export class StudentSharesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
  ) {}

  async create(dto: CreateStudentShareDto, userId: string, expiresInDays = 7) {
    const student = await this.prisma.student.findFirst({
      where: {
        uuid: dto.studentUuid,
        deletedAt: null,
        organization: { userId, deletedAt: null },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with UUID ${dto.studentUuid} not found`);
    }

    const shareId = generateShareId();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + expiresInDays);

    const share = await this.prisma.studentShare.create({
      data: {
        shareId,
        studentId: student.id,
        showPayments: dto.showPayments ?? true,
        expiresAt,
      },
    });

    return {
      success: true,
      data: { shareId: share.shareId, showPayments: share.showPayments, expiresAt: share.expiresAt },
    };
  }

  async findAllByStudent(studentUuid: string, userId: string) {
    const student = await this.prisma.student.findFirst({
      where: {
        uuid: studentUuid,
        deletedAt: null,
        organization: { userId, deletedAt: null },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with UUID ${studentUuid} not found`);
    }

    const shares = await this.prisma.studentShare.findMany({
      where: { studentId: student.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { shareId: true, showPayments: true, expiresAt: true, createdAt: true },
    });

    return { success: true, data: shares };
  }

  async remove(shareId: string, userId: string) {
    const share = await this.prisma.studentShare.findFirst({
      where: {
        shareId,
        deletedAt: null,
        student: { organization: { userId, deletedAt: null } },
      },
    });

    if (!share) {
      throw new NotFoundException('Share link not found');
    }

    await this.prisma.studentShare.update({
      where: { id: share.id },
      data: { deletedAt: new Date() },
    });

    return { success: true };
  }

  // 만료/삭제/미존재는 모두 404 (공유 페이지에서 깔끔한 not-found 처리)
  private async findActiveShare(shareId: string) {
    const share = await this.prisma.studentShare.findUnique({
      where: { shareId },
      select: {
        shareId: true,
        showPayments: true,
        expiresAt: true,
        deletedAt: true,
        student: {
          select: {
            id: true,
            name: true,
            nextPaymentAt: true,
            deletedAt: true,
            organization: {
              select: {
                name: true,
                logoImageUrl: true,
                profileName: true,
                profileImageUrl: true,
                userId: true,
              },
            },
          },
        },
      },
    });

    if (!share || share.deletedAt || share.expiresAt < new Date()) {
      throw new NotFoundException('Share link not found');
    }

    if (share.student.deletedAt) {
      throw new NotFoundException('Student not found');
    }

    return share;
  }

  // 납부 상태 판정은 학생 단위 잔액: 미수 = Σprice − Σ양수입금 (환불은 미수를 만들지 않는다)
  private async hasOutstanding(studentId: number) {
    const balances = await getStudentBalances(this.prisma, [studentId]);
    return (balances.get(studentId)?.outstandingAmount ?? 0) > 0;
  }

  // 공유 링크 만료까지 남은 시간 (초, 최소 1시간)
  private getSignedUrlTtl(expiresAt: Date) {
    return Math.max(Math.floor((expiresAt.getTime() - Date.now()) / 1000), 3600);
  }

  /**
   * 레슨(수강권) 한 쪽을 최신순으로 조회. 수업이 없는 레슨과 레슨에 속하지 않은 수업은 나오지 않는다.
   * hasUnpaid 가 null 이면 결제 정보를 숨긴 공유. 금액은 응답에 싣지 않는다.
   */
  private async findLessonsPage(studentId: number, hasUnpaid: boolean | null, cursor?: string) {
    let after: Prisma.InvoiceWhereInput = {};
    if (cursor) {
      // 커서 레슨이 그 사이 삭제됐어도 위치는 유효하므로 deletedAt 은 보지 않는다
      const last = await this.prisma.invoice.findFirst({
        where: { uuid: cursor, studentId },
        select: { id: true, periodStart: true, createdAt: true },
      });
      if (!last) {
        throw new BadRequestException('Invalid cursor');
      }
      const { id, periodStart, createdAt } = last;
      after = {
        OR: [
          { periodStart: { lt: periodStart } },
          { periodStart, createdAt: { lt: createdAt } },
          { periodStart, createdAt, id: { lt: id } },
        ],
      };
    }

    const candidates = await this.prisma.invoice.findMany({
      where: {
        studentId,
        deletedAt: null,
        sessions: { some: { deletedAt: null } },
        ...after,
      },
      orderBy: [{ periodStart: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: SHARE_PAGE_LESSONS + 1, // 한 건 더 받아 다음 쪽 유무 판단
      select: {
        id: true,
        uuid: true,
        title: true,
        periodStart: true,
        periodEnd: true,
        price: true,
        invoicePayments: {
          where: { payment: { deletedAt: null } },
          select: { id: true },
          take: 1,
        },
        _count: { select: { sessions: { where: { deletedAt: null } } } },
      },
    });

    let pageSize = 0;
    let sessionCount = 0;
    while (
      pageSize < candidates.length
      && pageSize < SHARE_PAGE_LESSONS
      && sessionCount < SHARE_PAGE_SESSIONS
    ) {
      sessionCount += candidates[pageSize]._count.sessions;
      pageSize += 1;
    }
    const page = candidates.slice(0, pageSize);

    const sessions = await this.prisma.session.findMany({
      where: { invoiceId: { in: page.map(invoice => invoice.id) }, deletedAt: null },
      orderBy: [{ sessionAt: 'asc' }, { id: 'asc' }],
      select: { invoiceId: true, ...SHARED_SESSION_SELECT },
    });

    const lessons = page.map((invoice) => {
      let paymentStatus: 'paid' | 'unpaid' | null = null;
      if (hasUnpaid !== null && invoice.price > 0) {
        // 여러 달 치를 한 번에 받으면 레슨 하나에만 연결되므로, 학생에게 미납이 없으면 완납으로 본다
        paymentStatus = invoice.invoicePayments.length > 0 || !hasUnpaid ? 'paid' : 'unpaid';
      }
      return {
        uuid: invoice.uuid,
        title: invoice.title,
        periodStart: invoice.periodStart,
        periodEnd: invoice.periodEnd,
        paymentStatus,
        sessions: sessions
          .filter(session => session.invoiceId === invoice.id)
          .map(({ invoiceId: _invoiceId, ...session }) => session),
      };
    });

    return {
      lessons,
      nextCursor: candidates.length > pageSize ? page[pageSize - 1].uuid : null,
    };
  }

  // 공유 뷰의 "더보기" — 다음 레슨 쪽
  async getLessonsByShareId(shareId: string, cursor?: string) {
    const share = await this.findActiveShare(shareId);
    const hasUnpaid = share.showPayments ? await this.hasOutstanding(share.student.id) : null;
    const page = await this.findLessonsPage(share.student.id, hasUnpaid, cursor);

    return {
      success: true,
      data: this.transformMediaUrlsToSigned(page, this.getSignedUrlTtl(share.expiresAt)),
    };
  }

  async getByShareId(shareId: string) {
    const share = await this.findActiveShare(shareId);

    // 최근 세션 (표시용 제한 — 수년치 이력·미디어를 한 페이지에 쏟지 않음)
    const recentSessions = await this.prisma.session.findMany({
      where: { studentId: share.student.id, deletedAt: null },
      orderBy: { sessionAt: 'desc' },
      take: SHARE_RECENT_SESSIONS,
      select: SHARED_SESSION_SELECT,
    });

    // 납부 상태 (showPayments 켜진 공유만) — 미수 여부만 노출, 금액은 비노출 (§6-10)
    const hasUnpaid = share.showPayments ? await this.hasOutstanding(share.student.id) : null;
    const lessonsPage = await this.findLessonsPage(share.student.id, hasUnpaid);

    // 비로그인 공유 뷰의 표기 기준 타임존 = 소유자(튜터)의 설정. userId 자체는 노출하지 않는다
    const { userId: ownerUserId, ...organization } = share.student.organization;
    const ownerSettings = await this.prisma.userSettings.findUnique({
      where: { userId: ownerUserId },
      select: { timezone: true },
    });

    const data = this.transformMediaUrlsToSigned(
      {
        student: {
          name: share.student.name,
          nextPaymentAt: share.showPayments ? share.student.nextPaymentAt : null,
          organization,
        },
        showPayments: share.showPayments,
        hasUnpaid,
        sessions: recentSessions.slice().reverse(), // 화면은 오래된 순
        ...lessonsPage,
      },
      this.getSignedUrlTtl(share.expiresAt),
    );

    return {
      success: true,
      data: {
        ...data,
        timezone: ownerSettings?.timezone ?? 'UTC',
        expiresAt: share.expiresAt,
      },
    };
  }

  /**
   * 공유 데이터 내의 모든 미디어 파일 URL을 CloudFront Signed URL로 변환.
   * CloudFront signing이 설정되지 않은 경우 원본 URL 유지
   */
  private transformMediaUrlsToSigned<T extends { sessions?: unknown; lessons?: unknown; student?: unknown }>(
    payload: T,
    expiresInSeconds: number,
  ): T {
    if (!this.s3Service.isSigningConfigured()) {
      return payload;
    }

    // Deep clone to avoid mutating original
    const result = JSON.parse(JSON.stringify(payload));

    const sessions = [
      ...(result.sessions ?? []),
      ...(result.lessons ?? []).flatMap((lesson: { sessions: unknown[] }) => lesson.sessions),
    ];
    for (const session of sessions) {
      for (const smf of session.sessionMediaFiles ?? []) {
        if (smf.mediaFile?.url) {
          const signedUrl = this.getSignedUrlFromCdnUrl(smf.mediaFile.url, expiresInSeconds);
          if (signedUrl) {
            smf.mediaFile.url = signedUrl;
          }
        }
      }
    }

    // 조직 프로필/로고 이미지도 서명 (비로그인 공유 뷰에서 users/ 보호경로 접근용)
    const organization = result.student?.organization;
    if (organization) {
      if (organization.profileImageUrl) {
        const signed = this.getSignedUrlFromCdnUrl(organization.profileImageUrl, expiresInSeconds);
        if (signed) organization.profileImageUrl = signed;
      }
      if (organization.logoImageUrl) {
        const signed = this.getSignedUrlFromCdnUrl(organization.logoImageUrl, expiresInSeconds);
        if (signed) organization.logoImageUrl = signed;
      }
    }

    return result;
  }

  /**
   * CDN URL에서 S3 key를 추출하고 signed URL 생성
   */
  private getSignedUrlFromCdnUrl(cdnUrl: string, expiresInSeconds: number): string | null {
    try {
      const url = new URL(cdnUrl);
      const key = url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname;

      // users/ 경로의 파일만 signed URL로 변환 (보호된 파일)
      if (key.startsWith('users/')) {
        return this.s3Service.getSignedDownloadUrl(key, expiresInSeconds);
      }

      // 공개 파일은 원본 URL 유지
      return null;
    }
    catch {
      return null;
    }
  }

  /**
   * [레거시] 구 LessonShare 공개 조회 — 링크는 최대 7일 만료라 lessons drop 마이그레이션 전까지만 유지.
   * 응답 형태는 구 getByShareId와 동일 (payment는 존재 여부만).
   */
  async getByLegacyLessonShareId(shareId: string) {
    const share = await this.prisma.lessonShare.findUnique({
      where: { shareId },
      select: {
        shareId: true,
        expiresAt: true,
        deletedAt: true,
        lesson: {
          select: {
            uuid: true,
            title: true,
            notes: true,
            deletedAt: true,
            student: {
              select: {
                name: true,
                nextPaymentAt: true,
                organization: {
                  select: {
                    name: true,
                    logoImageKey: true,
                    logoImageUrl: true,
                    profileName: true,
                    profileImageUrl: true,
                    userId: true,
                  },
                },
              },
            },
            sessions: {
              where: { deletedAt: null },
              orderBy: { sessionAt: 'asc' },
              select: {
                uuid: true,
                sessionAt: true,
                duration: true,
                notes: true,
                status: true,
                feedback: {
                  where: { deletedAt: null },
                  select: { notes: true },
                },
                sessionMediaFiles: {
                  orderBy: { createdAt: 'asc' },
                  select: {
                    mediaFile: {
                      select: { uuid: true, url: true, type: true, fileName: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!share || share.deletedAt || share.expiresAt < new Date()) {
      throw new NotFoundException('Share link not found');
    }

    if (share.lesson.deletedAt) {
      throw new NotFoundException('Lesson not found');
    }

    const expiresInSeconds = Math.max(
      Math.floor((share.expiresAt.getTime() - Date.now()) / 1000),
      3600,
    );

    // 표기 기준 타임존 = 소유자(튜터)의 설정. userId 자체는 노출하지 않는다
    const { userId: ownerUserId, ...organization } = share.lesson.student.organization;
    const ownerSettings = await this.prisma.userSettings.findUnique({
      where: { userId: ownerUserId },
      select: { timezone: true },
    });

    // 구 응답 형태 유지 — 입금이 학생 직속이 되어 청구별 납부 여부를 알 수 없으므로 payment는 항상 null (뱃지 미표시)
    const lesson = this.transformMediaUrlsToSigned(
      {
        ...share.lesson,
        student: { ...share.lesson.student, organization },
        payment: null,
      },
      expiresInSeconds,
    );

    return {
      success: true,
      data: {
        lesson,
        timezone: ownerSettings?.timezone ?? 'UTC',
        expiresAt: share.expiresAt,
      },
    };
  }
}
