import { IsIn, IsInt, IsISO8601, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

export class CalendarPatrolsDto {
  @IsUUID() guardId!: string;
  @IsUUID() routeId!: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true }) serviceDate!: string;
  @IsIn(['fixed', 'random']) mode!: 'fixed' | 'random';
  @IsOptional() @Matches(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/) startsAt?: string;
  @IsInt() @Min(10) @Max(240) durationMinutes!: number;
}
