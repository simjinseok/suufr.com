import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/utils/api', () => ({ studentSharesApi: { getLessonsPage: vi.fn() } }));

import { studentSharesApi } from '@/utils/api';
import { ApiError } from '@/utils/api-client';
import { GET } from './route';

const getLessonsPage = vi.mocked(studentSharesApi.getLessonsPage);

function get(shareId: string, query = '') {
  return GET(
    new NextRequest(`http://localhost/api/student-shares/${shareId}/lessons${query}`),
    { params: Promise.resolve({ shareId }) },
  );
}

describe('GET /api/student-shares/[shareId]/lessons', () => {
  beforeEach(() => {
    getLessonsPage.mockReset();
  });

  it('커서를 넘기고 받은 쪽을 캐시 금지로 돌려준다', async () => {
    const page = { lessons: [], nextCursor: 'next' };
    getLessonsPage.mockResolvedValue({ success: true, data: page });

    const response = await get('abcd1234', '?cursor=prev');

    expect(getLessonsPage).toHaveBeenCalledWith('abcd1234', 'prev');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ data: page });
  });

  it('커서가 없으면 undefined 로 넘긴다', async () => {
    getLessonsPage.mockResolvedValue({ success: true, data: { lessons: [], nextCursor: null } });
    await get('abcd1234');
    expect(getLessonsPage).toHaveBeenCalledWith('abcd1234', undefined);
  });

  it.each(['abc', 'abcd12345', 'abcd-234', '../admin'])('형식이 다른 shareId(%s)는 api 를 부르지 않고 404', async (shareId) => {
    const response = await get(shareId);
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(getLessonsPage).not.toHaveBeenCalled();
  });

  it.each([
    [400, 400],
    [404, 404],
    [429, 429],
    [401, 502],
    [500, 502],
    [0, 502],
  ])('api 상태 %i 는 %i 로 돌려준다', async (status, expected) => {
    getLessonsPage.mockRejectedValue(new ApiError('api 원문', { status }));

    const response = await get('abcd1234');

    expect(response.status).toBe(expected);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ message: '지난 수업을 불러오지 못했습니다.' });
  });

  it('ApiError 가 아닌 실패는 502', async () => {
    getLessonsPage.mockRejectedValue(new Error('boom'));
    const response = await get('abcd1234');
    expect(response.status).toBe(502);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  });
});
