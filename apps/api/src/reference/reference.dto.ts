import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize,ArrayUnique, IsArray, IsBoolean, IsIn, IsISO8601, IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, Min, Length, ValidateNested } from 'class-validator';
import { CreateSiteDto } from '../admin/dto/create-site.dto';
export class StartReferenceDto {
  @IsUUID() routeId!: string;
  @IsOptional() @IsBoolean() noticeAccepted?: boolean;
}
export class ReferenceNfcFixDto {
  @IsNumber() @Min(-90) @Max(90) latitude!: number;
  @IsNumber() @Min(-180) @Max(180) longitude!: number;
  @IsNumber() @Min(0.01) @Max(30) accuracyM!: number;
}
class ReferenceCheckpointTask {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(2,200) label!: string;
  @IsIn(['si_no','texto','foto']) responseType!: 'si_no' | 'texto' | 'foto';
  @IsOptional() @IsBoolean() requiresPhoto?: boolean;
}
class ReferenceCheckpointSetup {
  @IsString() @Length(2,120) name!: string;
  @Matches(/^(?:[A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})$/) uid!: string;
  @IsOptional() @IsBoolean() requiresPhoto?: boolean;
  @IsOptional() @ValidateNested() @Type(() => ReferenceNfcFixDto) fix?: ReferenceNfcFixDto;
  @IsOptional() @IsArray() @ArrayMaxSize(100)
  @ValidateNested({ each: true }) @Type(() => ReferenceCheckpointTask) tasks?: ReferenceCheckpointTask[];
}
export class ReferenceSetupDto extends CreateSiteDto {
  @IsOptional() @IsUUID() siteId?: string;
  @IsUUID() setupId!: string;
  @IsString() @Length(2,120) routeName!: string;
  @IsInt() @Min(5) @Max(240) estimatedDurationMin!: number;
  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(50) @ArrayUnique((point: ReferenceCheckpointSetup) => point.uid)
  @ValidateNested({ each: true }) @Type(() => ReferenceCheckpointSetup) points!: ReferenceCheckpointSetup[];
}
export class ReferencePointDto {
  @IsUUID() clientPointId!: string;
  @IsISO8601({ strict: true }) recordedAt!: string;
  @IsNumber() @Min(-90) @Max(90) latitude!: number;
  @IsNumber() @Min(-180) @Max(180) longitude!: number;
  @IsNumber() @Min(0.01) @Max(10000) accuracyM!: number;
  @IsOptional() @IsNumber() @Min(0) @Max(200) speedMps?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(360) heading?: number;
  @IsBoolean() stationary!: boolean;
  @IsInt() @Min(0) @Max(10000) accelSamples!: number;
  @IsInt() @Min(0) @Max(10000) gyroSamples!: number;
  @IsInt() @Min(0) @Max(1000) satellitesUsed!: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) accelRmsG?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) gyroRmsRadS?: number;
}
export class ReferenceBatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ReferencePointDto)
  points!: ReferencePointDto[];
}
export class ReferenceScanDto {
  @IsUUID() clientScanId!: string;
  @IsString() @Matches(/^[0-9A-F]{4,64}$/) uid!: string;
  @IsISO8601({ strict: true }) scannedAt!: string;
  @IsOptional() @ValidateNested() @Type(() => ReferenceNfcFixDto) fix?: ReferenceNfcFixDto;
}
