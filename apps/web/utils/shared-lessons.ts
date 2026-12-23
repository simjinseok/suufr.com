import type { SharedLesson } from './api/student-shares';
import { invoicePeriodLabel } from './invoice-label';

export function sharedLessonTitle(lesson: Pick<SharedLesson, 'title' | 'periodStart' | 'periodEnd'>): string {
  return lesson.title?.trim() || (invoicePeriodLabel(lesson) ?? '');
}

// 쪽을 넘기는 사이 순서가 바뀌면 같은 레슨이 다시 올 수 있어 uuid 로 거른다
export function appendLessons(prev: SharedLesson[], next: SharedLesson[]): SharedLesson[] {
  const seen = new Set(prev.map(lesson => lesson.uuid));
  return [...prev, ...next.filter(lesson => !seen.has(lesson.uuid))];
}
