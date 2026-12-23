import type { NextRequest } from 'next/server';

import { NextResponse } from 'next/server';
import { studentSharesApi } from '@/utils/api';
import { ApiError } from '@/utils/api-client';

const SHARE_ID = /^[A-Za-z0-9]{8}$/;
// 화면이 만료와 잠시 뒤 재시도를 구분할 수 있게 그대로 넘기는 상태
const PASSED_STATUSES = [400, 404, 429];
// 응답에 서명 URL 이 들어 있다
const HEADERS = { 'Cache-Control': 'private, no-store' };

function errorResponse(status: number) {
  return NextResponse.json(
    { message: '지난 수업을 불러오지 못했습니다.' },
    { status, headers: HEADERS },
  );
}

// 공유 페이지의 "더보기"용 공개 프록시 — 로그인 없이 shareId 로만 조회
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ shareId: string }> },
) {
  const { shareId } = await params;
  if (!SHARE_ID.test(shareId)) return errorResponse(404);

  const cursor = request.nextUrl.searchParams.get('cursor') ?? undefined;

  try {
    const { data } = await studentSharesApi.getLessonsPage(shareId, cursor);

    return NextResponse.json({ data }, { headers: HEADERS });
  }
  catch (error) {
    const status = error instanceof ApiError && PASSED_STATUSES.includes(error.status) ? error.status : 502;

    return errorResponse(status);
  }
}
