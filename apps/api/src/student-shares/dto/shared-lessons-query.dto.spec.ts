import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { SharedLessonsQueryDto } from './shared-lessons-query.dto';

// main.ts 의 전역 ValidationPipe 와 동일한 옵션으로 검증한다
const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
});

async function validate(query: unknown) {
  return pipe.transform(query, { type: 'query', metatype: SharedLessonsQueryDto });
}

describe('SharedLessonsQueryDto', () => {
  it('커서가 없거나 UUID 면 통과한다', async () => {
    const cursor = '0190a000-0000-7000-8000-000000000001';
    expect((await validate({})).cursor).toBeUndefined();
    expect((await validate({ cursor })).cursor).toBe(cursor);
  });

  it.each([
    ['UUID 가 아닌 커서', { cursor: 'abc' }],
    ['모르는 키', { limit: '100' }],
  ])('%s 는 거부된다', async (_label, query) => {
    await expect(validate(query)).rejects.toBeInstanceOf(BadRequestException);
  });
});
