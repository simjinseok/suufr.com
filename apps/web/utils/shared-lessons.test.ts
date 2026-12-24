import { describe, expect, it } from 'vitest';
import type { SharedLesson } from './api/student-shares';
import { appendLessons, sharedLessonTitle } from './shared-lessons';

const period = {
  periodStart: '2026-10-01T00:00:00.000Z',
  periodEnd: '2026-10-31T00:00:00.000Z',
};

function lesson(uuid: string, title: string | null = null): SharedLesson {
  return { uuid, title, ...period, paymentStatus: null, sessions: [] };
}

describe('sharedLessonTitle', () => {
  it('제목이 있으면 제목을 쓴다', () => {
    expect(sharedLessonTitle({ title: '10월 피아노', ...period })).toBe('10월 피아노');
  });

  it('제목이 없거나 공백뿐이면 기간을 쓴다', () => {
    expect(sharedLessonTitle({ title: null, ...period })).toBe('10월 1일~10월 31일');
    expect(sharedLessonTitle({ title: '', ...period })).toBe('10월 1일~10월 31일');
    expect(sharedLessonTitle({ title: '  ', ...period })).toBe('10월 1일~10월 31일');
  });

  it('종료일이 없으면 시작일만 쓴다', () => {
    expect(sharedLessonTitle({ title: null, ...period, periodEnd: null })).toBe('10월 1일~');
  });
});

describe('appendLessons', () => {
  it('받은 순서대로 뒤에 붙인다', () => {
    const result = appendLessons([lesson('c'), lesson('a')], [lesson('d'), lesson('b')]);
    expect(result.map(({ uuid }) => uuid)).toEqual(['c', 'a', 'd', 'b']);
  });

  it('이미 있는 레슨은 버리고 먼저 받은 것을 남긴다', () => {
    const result = appendLessons([lesson('a', '먼저'), lesson('b')], [lesson('a', '나중'), lesson('c')]);
    expect(result.map(({ uuid }) => uuid)).toEqual(['a', 'b', 'c']);
    expect(result[0].title).toBe('먼저');
  });
});
