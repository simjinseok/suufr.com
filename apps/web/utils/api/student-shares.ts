import { apiClient } from '../api-client';
import type { SessionStatus } from '../session-status';

type StudentShare = {
  shareId: string;
  showPayments: boolean;
  expiresAt: string;
  createdAt: string;
};

type ListStudentSharesResponse = {
  success: boolean;
  data: StudentShare[];
};

type CreateStudentShareResponse = {
  success: boolean;
  data: {
    shareId: string;
    showPayments: boolean;
    expiresAt: string;
  };
};

type SharedOrganization = {
  name: string;
  logoImageUrl: string | null;
  profileName: string | null;
  profileImageUrl: string | null;
};

type SharedSession = {
  uuid: string;
  sessionAt: string;
  duration: number;
  notes: string;
  status: SessionStatus;
  type: 'regular' | 'trial' | 'comp';
  sessionMediaFiles?: Array<{
    mediaFile: {
      uuid: string;
      url: string;
      type: 'image' | 'video' | 'document';
      fileName: string | null;
    };
  }>;
  feedback: {
    notes: string;
  } | null;
};

// 공유 뷰의 레슨 = 수강권(Invoice)
export type SharedLesson = {
  uuid: string;
  title: string | null;
  periodStart: string;
  periodEnd: string | null;
  paymentStatus: 'paid' | 'unpaid' | null; // null = 뱃지 없음
  sessions: SharedSession[];
};

export type SharedLessonsPage = {
  lessons: SharedLesson[];
  nextCursor: string | null;
};

export type SharedStudentData = {
  student: {
    nextPaymentAt: string | null;
    organization: {
      name: string;
      logoImageUrl: string | null;
    };
  };
  showPayments: boolean;
  timezone: string; // 표기 기준 = 소유자(튜터)의 설정 타임존
  expiresAt: string;
} & SharedLessonsPage;

type SharedStudentResponse = {
  success: boolean;
  data: SharedStudentData;
};

type SharedLessonsPageResponse = {
  success: boolean;
  data: SharedLessonsPage;
};

// [레거시] 구 LessonShare 공유 뷰 응답 (drop 마이그레이션 전까지 유지)
type LegacySharedLesson = {
  uuid: string;
  title: string;
  notes: string;
  student: {
    name: string;
    nextPaymentAt: string | null;
    organization: SharedOrganization & { logoImageKey: string | null };
  };
  payment: { id: number } | null;
  sessions: SharedSession[];
};

type LegacySharedLessonResponse = {
  success: boolean;
  data: {
    lesson: LegacySharedLesson;
    timezone: string; // 표기 기준 = 소유자(튜터)의 설정 타임존
    expiresAt: string;
  };
};

export const studentSharesApi = {
  listByStudent: (studentUuid: string) =>
    apiClient<ListStudentSharesResponse>('/api/student-shares', { params: { studentUuid } }),

  create: (data: { studentUuid: string; showPayments?: boolean }) =>
    apiClient<CreateStudentShareResponse>('/api/student-shares', { method: 'POST', body: data }),

  remove: (shareId: string) =>
    apiClient<{ success: boolean }>(`/api/student-shares/${shareId}`, { method: 'DELETE' }),

  getByShareId: (shareId: string) =>
    apiClient<SharedStudentResponse>(`/api/student-shares/${shareId}`),

  getLessonsPage: (shareId: string, cursor?: string) =>
    apiClient<SharedLessonsPageResponse>(`/api/student-shares/${shareId}/lessons`, { params: { cursor } }),

  getByLegacyLessonShareId: (shareId: string) =>
    apiClient<LegacySharedLessonResponse>(`/api/lessons/share/${shareId}`),
};
