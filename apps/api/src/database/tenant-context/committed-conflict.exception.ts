import { ConflictException } from '@nestjs/common';

/** A conflict whose audit record has already been written in the current transaction. */
export class CommittedConflictException extends ConflictException {}
