import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
export class SiteFilter {
  @IsOptional() @IsUUID() siteId?:string;
}
export class OperationsQuery extends SiteFilter {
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
export class RutDto {
  @IsString() @MaxLength(16) rut!:string;
}
export class PatrolPdfQuery {
  @IsOptional() @IsIn(['true','false']) photos?:'true'|'false';
}
