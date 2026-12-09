import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';

interface HttpErrorLike {
  status?: number;
  statusCode?: number;
  expose?: boolean;
}

function isClientHttpError(e: unknown): e is HttpErrorLike {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as HttpErrorLike).status ?? (e as HttpErrorLike).statusCode;
  return typeof code === 'number' && code >= 400 && code < 500 && (e as HttpErrorLike).expose === true;
}

/**
 * One consistent error shape, and no internals (stack traces, SQL, Prisma
 * messages) ever leave the process. Unexpected errors are logged with the
 * request id so support can correlate a user's report to a log line.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') {
      this.logger.error(exception instanceof Error ? exception.stack : String(exception));
      return;
    }
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { id?: string }>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: Record<string, unknown> = { message: 'Internal server error' };

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r = exception.getResponse();
      body = typeof r === 'string' ? { message: r } : { ...(r as object) };
    } else if (isClientHttpError(exception)) {
      // body-parser / http-errors (oversized or malformed JSON): a client mistake, not a server fault.
      status = exception.status ?? exception.statusCode ?? 400;
      body = { message: status === 413 ? 'Request body is too large' : status === 400 ? 'Malformed request body' : 'Bad request' };
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        body = { message: 'A record with these details already exists' };
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        body = { message: 'Record not found' };
      } else if (exception.code === 'P2003') {
        status = HttpStatus.BAD_REQUEST;
        body = { message: 'Referenced record does not exist' };
      }
    }

    if (status >= 500) {
      this.logger.error(
        `[${req.id}] ${req.method} ${req.path} -> ${status}: ${exception instanceof Error ? exception.stack : String(exception)}`,
      );
    }

    res.status(status).json({ statusCode: status, ...body, requestId: req.id });
  }
}
