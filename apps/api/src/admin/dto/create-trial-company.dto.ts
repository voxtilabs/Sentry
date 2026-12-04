import { Transform } from 'class-transformer';
import { IsString, Length } from 'class-validator';

export class CreateTrialCompanyDto {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(2, 100) displayName!: string;

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(3, 160) legalName!: string;
}
