'use client';
import * as React from 'react';
import { format } from 'date-fns';
import { ko } from 'date-fns/locale/ko';
import { tz } from '@date-fns/tz';
import { Button } from '@heroui/react';
import { useTimeZone } from '@/contexts/timezone';
import type { SharedLesson, SharedLessonsPage } from '@/utils/api/student-shares';
import { isFinished, SESSION_STATUS_LABEL } from '@/utils/session-status';
import { appendLessons, sharedLessonTitle } from '@/utils/shared-lessons';

import { CircleIcon, CircleCheckBigIcon, CircleXIcon, ImageIcon, Video, FileTextIcon } from 'lucide-react';

interface Props {
  shareId: string;
  initialLessons: SharedLesson[];
  initialNextCursor: string | null;
}

function getFileIcon(type: 'image' | 'video' | 'document') {
  switch (type) {
    case 'image':
      return <ImageIcon className="size-4 text-gray-400" />;
    case 'video':
      return <Video className="size-4 text-gray-400" />;
    case 'document':
    default:
      return <FileTextIcon className="size-4 text-gray-400" />;
  }
}

function SessionRow({ session }: { session: SharedLesson['sessions'][number] }) {
  const timeZone = useTimeZone();
  return (
    <li className="flex items-start gap-2">
      <div className="size-6 flex items-center justify-center flex-shrink-0 mt-0.5">
        {session.status === 'absent'
          ? (
              <CircleXIcon
                width={20}
                height={20}
                className="text-gray-400"
              />
            )
          : isFinished(session.status)
            ? (
                <CircleCheckBigIcon
                  width={20}
                  height={20}
                  className="text-green-600"
                />
              )
            : (
                <CircleIcon
                  width={20}
                  height={20}
                  className="text-amber-500"
                />
              )}
      </div>
      <div className="flex-1">
        {/* 날짜/시간 표시 */}
        <div className="flex items-baseline gap-2 flex-wrap">
          <p className="font-semibold text-gray-900">
            {format(new Date(session.sessionAt), 'M월 d일', { locale: ko, in: tz(timeZone) })}
          </p>
          <span className="text-sm text-gray-500">
            (
            {format(new Date(session.sessionAt), 'E', { locale: ko, in: tz(timeZone) })}
            )
          </span>
          <span className="text-sm text-gray-600">
            {format(new Date(session.sessionAt), 'HH:mm', { locale: ko, in: tz(timeZone) })}
          </span>
          <span className="text-xs text-gray-400">
            ·
            {' '}
            {session.duration}
            분
          </span>
          {session.status === 'absent' && (
            <span className="text-sm text-gray-500">{SESSION_STATUS_LABEL.absent}</span>
          )}
        </div>

        {/* 세션 노트 */}
        {session.notes && (
          <p className="text-sm text-gray-600 whitespace-pre-wrap mt-1">
            {session.notes}
          </p>
        )}

        {/* 피드백 */}
        {session.feedback?.notes && (
          <div className="mt-2 p-3 bg-blue-50 rounded-lg">
            <p className="text-xs text-blue-600 font-medium">피드백</p>
            <p className="text-sm text-gray-700 whitespace-pre-wrap">
              {session.feedback.notes}
            </p>
          </div>
        )}

        {/* 첨부파일 */}
        {session.sessionMediaFiles && session.sessionMediaFiles.length > 0 && (
          <div className="mt-2 flex flex-col gap-1">
            {session.sessionMediaFiles.map(({ mediaFile }) => (
              <a
                key={mediaFile.uuid}
                href={mediaFile.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 px-2 py-1.5 bg-gray-50 rounded-lg text-sm text-gray-600 hover:text-gray-900 hover:bg-gray-100"
              >
                {getFileIcon(mediaFile.type)}
                <span className="truncate max-w-[200px]">{mediaFile.fileName || '파일'}</span>
              </a>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

function LessonCard({ lesson }: { lesson: SharedLesson }) {
  return (
    <div className="bg-white py-4 border border-gray-100 rounded-xl shadow-xs">
      <div className="px-4">
        <h2 className="text-lg font-semibold text-gray-900 wrap-anywhere">{sharedLessonTitle(lesson)}</h2>
      </div>
      <hr className="my-4 h-px border-none w-full bg-gray-200" />
      <ul className="px-5 space-y-4">
        {lesson.sessions.map(session => (
          <SessionRow key={session.uuid} session={session} />
        ))}
      </ul>
      {lesson.paymentStatus && (
        <>
          <hr className="my-4 h-px border-none w-full bg-gray-200" />
          <div className="px-5 flex items-center justify-end">
            {lesson.paymentStatus === 'unpaid'
              ? (
                  <span className="text-xs font-medium text-amber-600 bg-amber-50 px-2 py-1 rounded-full">
                    미납
                  </span>
                )
              : (
                  <span className="text-xs font-medium text-green-600 bg-green-50 px-2 py-1 rounded-full">
                    완납
                  </span>
                )}
          </div>
        </>
      )}
    </div>
  );
}

export default function StudentView({ shareId, initialLessons, initialNextCursor }: Props) {
  const [lessons, setLessons] = React.useState(initialLessons);
  const [nextCursor, setNextCursor] = React.useState(initialNextCursor);
  const [isLoading, setIsLoading] = React.useState(false);
  const [hasError, setHasError] = React.useState(false);
  // state는 다음 렌더에야 반영되므로 연속 클릭은 ref로 막는다
  const isLoadingRef = React.useRef(false);

  const handleLoadMore = async () => {
    if (!nextCursor || isLoadingRef.current) return;

    isLoadingRef.current = true;
    setIsLoading(true);
    setHasError(false);

    try {
      const response = await fetch(
        `/api/student-shares/${encodeURIComponent(shareId)}/lessons?cursor=${encodeURIComponent(nextCursor)}`,
      );

      // 만료·무효화된 링크 — 새로 고치면 서버가 만료 페이지를 그린다. 그동안 버튼은 잠가 둔다
      if (response.status === 404 || response.status === 400) {
        window.location.reload();
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const { data } = await response.json() as { data: SharedLessonsPage };
      if (!Array.isArray(data.lessons) || (data.nextCursor !== null && typeof data.nextCursor !== 'string')) {
        throw new Error('잘못된 응답');
      }

      setLessons(prev => appendLessons(prev, data.lessons));
      setNextCursor(data.nextCursor);
    }
    catch {
      setHasError(true);
    }

    isLoadingRef.current = false;
    setIsLoading(false);
  };

  if (lessons.length === 0) {
    return (
      <div className="bg-white py-4 border border-gray-100 rounded-xl shadow-xs">
        <div className="px-5 py-5 text-center text-gray-500">
          아직 기록된 수업이 없어요
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {lessons.map(lesson => (
        <LessonCard key={lesson.uuid} lesson={lesson} />
      ))}
      {nextCursor !== null && (
        <div>
          <Button variant="secondary" className="w-full" onPress={handleLoadMore} isPending={isLoading}>
            더보기
          </Button>
          {hasError && (
            <p role="alert" className="mt-2 text-center text-sm text-gray-500">
              불러오지 못했어요. 잠시 후 다시 시도해 주세요
            </p>
          )}
        </div>
      )}
    </div>
  );
}
