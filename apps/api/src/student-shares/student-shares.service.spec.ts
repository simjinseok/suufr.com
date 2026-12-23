import { BadRequestException, NotFoundException } from '@nestjs/common';
import { StudentSharesService } from './student-shares.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { S3Service } from '../s3/s3.service';

const CURSOR = '0190a000-0000-7000-8000-000000000001';
const PRIVATE_URL = 'https://cdn.suufr.com/users/1/a.png';
const PUBLIC_URL = 'https://cdn.suufr.com/public/a.png';

type LessonInput = { id: number; sessionCount?: number; price?: number; linked?: boolean };

// 조회 select 밖의 값(notes 등)도 일부러 넣어 응답에 새지 않는지 본다
function lessonRow({ id, sessionCount = 1, price = 100000, linked = false }: LessonInput) {
  return {
    id,
    uuid: `lesson-${id}`,
    title: `레슨 ${id}`,
    periodStart: new Date('2026-12-01'),
    periodEnd: null,
    price,
    notes: '선생님 메모',
    invoicePayments: linked ? [{ id: 900 + id }] : [],
    _count: { sessions: sessionCount },
  };
}

function sessionRow(invoiceId: number, n: number, url = PUBLIC_URL) {
  return {
    invoiceId,
    uuid: `session-${invoiceId}-${n}`,
    sessionAt: new Date(Date.UTC(2026, 11, n + 1)),
    duration: 60,
    notes: null,
    status: 'done',
    type: 'regular',
    feedback: [],
    sessionMediaFiles: [{ mediaFile: { uuid: 'm', url, type: 'image', fileName: 'a.png' } }],
  };
}

function makeService(options: {
  share?: Record<string, unknown> | null;
  lessons?: LessonInput[];
  billed?: number;
  paid?: number;
  cursorRow?: unknown;
  signing?: boolean;
  mediaUrl?: string;
} = {}) {
  const rows = (options.lessons ?? []).map(lessonRow);
  const share = options.share === null
    ? null
    : {
        shareId: 'abcd1234',
        showPayments: true,
        expiresAt: new Date(Date.now() + 86_400_000),
        deletedAt: null,
        student: {
          id: 10,
          name: '김서연',
          nextPaymentAt: null,
          deletedAt: null,
          organization: {
            name: '학원', logoImageUrl: null, profileName: '선생님', profileImageUrl: null, userId: 'owner',
          },
        },
        ...options.share,
      };

  const invoiceFindMany = vi.fn().mockResolvedValue(rows);
  const invoiceFindFirst = vi.fn().mockResolvedValue(options.cursorRow ?? null);
  const sessionFindMany = vi.fn(async (args: { where: { invoiceId?: { in: number[] } } }) =>
    (args.where.invoiceId?.in ?? []).flatMap((id) => {
      const count = rows.find(row => row.id === id)!._count.sessions;
      return Array.from({ length: count }, (_, n) => sessionRow(id, n, options.mediaUrl));
    }));
  const paid = [{ studentId: 10, _sum: { amount: options.paid ?? 0 } }];

  const prisma = {
    studentShare: { findUnique: vi.fn().mockResolvedValue(share) },
    userSettings: { findUnique: vi.fn().mockResolvedValue({ timezone: 'Asia/Seoul' }) },
    session: { findMany: sessionFindMany },
    invoice: {
      findMany: invoiceFindMany,
      findFirst: invoiceFindFirst,
      groupBy: vi.fn().mockResolvedValue([{ studentId: 10, _sum: { price: options.billed ?? 100000 } }]),
    },
    payment: { groupBy: vi.fn().mockResolvedValue(paid) },
  } as unknown as PrismaService;
  const s3 = {
    isSigningConfigured: () => options.signing ?? false,
    getSignedDownloadUrl: (key: string) => `signed:${key}`,
  } as unknown as S3Service;

  return { service: new StudentSharesService(prisma, s3), invoiceFindMany, invoiceFindFirst, sessionFindMany };
}

describe('StudentSharesService 공유 검사', () => {
  it.each([
    ['없는 공유', null],
    ['삭제된 공유', { deletedAt: new Date() }],
    ['만료된 공유', { expiresAt: new Date(Date.now() - 1000) }],
    ['삭제된 학생', { student: { id: 10, deletedAt: new Date() } }],
  ])('%s 는 첫 화면과 더보기 모두 404', async (_label, share) => {
    const { service } = makeService({ share });
    await expect(service.getByShareId('abcd1234')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getLessonsByShareId('abcd1234')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('StudentSharesService 레슨 조회', () => {
  it('살아 있고 수업이 있는 레슨만 최신순으로 조회한다', async () => {
    const { service, invoiceFindMany } = makeService();
    await service.getLessonsByShareId('abcd1234');

    const args = invoiceFindMany.mock.calls[0][0];
    expect(args.where).toEqual({
      studentId: 10,
      deletedAt: null,
      sessions: { some: { deletedAt: null } },
    });
    expect(args.orderBy).toEqual([{ periodStart: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(11);
  });

  it('누적 수업이 20개에 닿으면 쪽을 끊는다', async () => {
    const lessons = [1, 2, 3, 4, 5, 6].map(id => ({ id, sessionCount: 4 }));
    const { service, sessionFindMany } = makeService({ lessons });
    const { data } = await service.getLessonsByShareId('abcd1234');

    expect(data.lessons.map(l => l.uuid)).toEqual(['lesson-1', 'lesson-2', 'lesson-3', 'lesson-4', 'lesson-5']);
    expect(data.nextCursor).toBe('lesson-5');
    expect(sessionFindMany.mock.calls[0][0].where).toEqual({ invoiceId: { in: [1, 2, 3, 4, 5] }, deletedAt: null });
  });

  it('회당 정산처럼 수업이 적은 레슨은 10개까지만 담는다', async () => {
    const lessons = Array.from({ length: 11 }, (_, i) => ({ id: i + 1 }));
    const { data } = await makeService({ lessons }).service.getLessonsByShareId('abcd1234');

    expect(data.lessons).toHaveLength(10);
    expect(data.nextCursor).toBe('lesson-10');
  });

  it('수업이 아주 많은 레슨도 자르지 않는다', async () => {
    const lessons = [{ id: 1, sessionCount: 150 }, { id: 2 }];
    const { data } = await makeService({ lessons }).service.getLessonsByShareId('abcd1234');

    expect(data.lessons).toHaveLength(1);
    expect(data.lessons[0].sessions).toHaveLength(150);
    expect(data.nextCursor).toBe('lesson-1');
  });

  it('남은 레슨이 없으면 nextCursor 는 null', async () => {
    // 마지막 레슨에서 정확히 20개를 채워도 다음 쪽은 없다
    const lessons = [1, 2, 3, 4, 5].map(id => ({ id, sessionCount: 4 }));
    const { data } = await makeService({ lessons }).service.getLessonsByShareId('abcd1234');

    expect(data.lessons).toHaveLength(5);
    expect(data.nextCursor).toBeNull();
  });

  it('커서보다 뒤인 레슨만 조회한다', async () => {
    const cursorRow = { id: 7, periodStart: new Date('2026-11-01'), createdAt: new Date('2026-10-30') };
    const { service, invoiceFindFirst, invoiceFindMany } = makeService({ cursorRow });
    await service.getLessonsByShareId('abcd1234', CURSOR);

    expect(invoiceFindFirst.mock.calls[0][0].where).toEqual({ uuid: CURSOR, studentId: 10 });
    expect(invoiceFindMany.mock.calls[0][0].where.OR).toEqual([
      { periodStart: { lt: cursorRow.periodStart } },
      { periodStart: cursorRow.periodStart, createdAt: { lt: cursorRow.createdAt } },
      { periodStart: cursorRow.periodStart, createdAt: cursorRow.createdAt, id: { lt: 7 } },
    ]);
  });

  it('이 학생의 레슨이 아닌 커서는 400', async () => {
    const { service } = makeService();
    await expect(service.getLessonsByShareId('abcd1234', CURSOR)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('StudentSharesService 납부 상태', () => {
  async function statuses(options: Parameters<typeof makeService>[0]) {
    const { data } = await makeService(options).service.getLessonsByShareId('abcd1234');
    return data.lessons.map(l => l.paymentStatus);
  }

  it('연결된 입금이 있으면 완납, 없고 학생에게 미납이 있으면 미납', async () => {
    const lessons = [{ id: 1, linked: true }, { id: 2 }];
    expect(await statuses({ lessons, billed: 200000, paid: 100000 })).toEqual(['paid', 'unpaid']);
  });

  it('연결이 없어도 학생에게 미납이 없으면 완납 (여러 달 치를 한 번에 받은 경우)', async () => {
    const lessons = [{ id: 1, linked: true }, { id: 2 }, { id: 3 }];
    expect(await statuses({ lessons, billed: 300000, paid: 300000 })).toEqual(['paid', 'paid', 'paid']);
  });

  it('0원 레슨은 상태가 없다', async () => {
    expect(await statuses({ lessons: [{ id: 1, price: 0 }] })).toEqual([null]);
  });

  it('결제 정보를 숨긴 공유는 상태가 없다', async () => {
    const lessons = [{ id: 1, linked: true }, { id: 2 }];
    expect(await statuses({ lessons, share: { showPayments: false } })).toEqual([null, null]);
  });
});

describe('StudentSharesService 공개 응답', () => {
  it('금액·내부 식별자·메모를 내보내지 않는다', async () => {
    const { service } = makeService({ lessons: [{ id: 1, linked: true }] });
    for (const response of [await service.getByShareId('abcd1234'), await service.getLessonsByShareId('abcd1234')]) {
      expect(JSON.stringify(response)).not.toMatch(/"(price|amount|invoicePayments|id|invoiceId|_count)"|선생님 메모/);
    }
  });

  it('첫 화면 응답은 기존 필드를 유지하고 첫 쪽을 함께 준다', async () => {
    const { service } = makeService({ lessons: [{ id: 1 }] });
    const { data } = await service.getByShareId('abcd1234');

    expect(data).toMatchObject({ hasUnpaid: true, sessions: [], student: { name: '김서연' }, timezone: 'Asia/Seoul' });
    expect(data.lessons.map(l => l.uuid)).toEqual(['lesson-1']);
    expect(data.nextCursor).toBeNull();
  });

  it.each([
    ['보호 경로는 서명한다', PRIVATE_URL, 'signed:users/1/a.png'],
    ['공개 경로는 그대로 둔다', PUBLIC_URL, PUBLIC_URL],
  ])('레슨 안 첨부파일: %s', async (_label, mediaUrl, expected) => {
    const { service } = makeService({ lessons: [{ id: 1 }], signing: true, mediaUrl });
    const first = await service.getByShareId('abcd1234');
    const next = await service.getLessonsByShareId('abcd1234');

    expect(first.data.lessons[0].sessions[0].sessionMediaFiles[0].mediaFile.url).toBe(expected);
    expect(next.data.lessons[0].sessions[0].sessionMediaFiles[0].mediaFile.url).toBe(expected);
  });
});
