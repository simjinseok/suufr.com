import { IsOptional, IsUUID } from 'class-validator';

export class SharedLessonsQueryDto {
  // 마지막으로 받은 레슨의 uuid
  @IsUUID()
  @IsOptional()
  cursor?: string;
}
