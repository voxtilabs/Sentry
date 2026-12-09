import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsISO8601, IsOptional, Length, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
export class SiteFilter {
  @IsOptional() @IsUUID() siteId?:string;
}
export class OperationsQuery extends SiteFilter {
  @IsOptional() @IsIn(['completada', 'en_curso', 'incompleta', 'vencida', 'atrasada', 'programada'])
  status?: 'completada' | 'en_curso' | 'incompleta' | 'vencida' | 'atrasada' | 'programada';
  @IsOptional() @IsIn(['true']) operationalDay?: 'true';
  @IsOptional() @IsISO8601() from?:string;
  @IsOptional() @IsISO8601() to?:string;
  @IsOptional() @Type(()=>Number) @IsInt() @Min(1) @Max(100) limit=50;
  @IsOptional() @Type(()=>Number) @IsInt() @Min(0) @Max(10000) offset=0;
}
export class RecipientsDto {
  @Transform(({value}:{value:unknown})=>Array.isArray(value)?value.map(v=>typeof v==='string'?v.trim().toLowerCase():v):value)
  @IsArray() @ArrayMaxSize(10) @IsEmail({}, {each:true}) recipients!:string[];
}
/** Solo opciones de correo; nunca permite editar otras reglas del recinto. */
export class MailSettingsDto extends RecipientsDto {
  @IsOptional() @IsBoolean() onlyBelowThreshold?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) threshold?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) hour?: number;
  @IsOptional() @IsBoolean() dailyEnabled?: boolean;
  @IsOptional() @IsBoolean() weeklyEnabled?: boolean;
  @IsOptional() @IsBoolean() monthlyEnabled?: boolean;
  @IsOptional() @IsBoolean() dailyIncludePhotos?: boolean;
  @IsOptional() @IsBoolean() dailyIncludeGuardNames?: boolean;
  @IsOptional() @IsBoolean() weeklyIncludePhotos?: boolean;
  @IsOptional() @IsBoolean() weeklyIncludeGuardNames?: boolean;
  @IsOptional() @IsBoolean() monthlyIncludePhotos?: boolean;
  @IsOptional() @IsBoolean() monthlyIncludeGuardNames?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsEmail({}, {each:true}) dailyRecipients?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsEmail({}, {each:true}) weeklyRecipients?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsEmail({}, {each:true}) monthlyRecipients?: string[];
}
export const GUARD_SHIFT_CATEGORIES = ['dia', 'tarde', 'noche'] as const;
export type GuardShiftCategory = typeof GUARD_SHIFT_CATEGORIES[number];

export class GuardContactDto {
  @IsOptional() @IsString() @MaxLength(16) rut?: string;
  @IsOptional() @IsString() @MaxLength(25) @Matches(/^(?:[+0-9() -]*[0-9][+0-9() -]*|)$/) phone?: string;
  @IsOptional() @IsString() @MaxLength(100) emergencyName?: string;
  @IsOptional() @IsString() @MaxLength(25) @Matches(/^(?:[+0-9() -]*[0-9][+0-9() -]*|)$/) emergencyPhone?: string;
  @IsOptional() @IsIn([...GUARD_SHIFT_CATEGORIES, '']) shiftCategory?: GuardShiftCategory | '';
}
export class PatrolPdfQuery {
  @IsOptional() @IsIn(['true','false']) photos?:'true'|'false';
}


export class CloseReviewDto {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(3, 300)
  note!: string;
}
