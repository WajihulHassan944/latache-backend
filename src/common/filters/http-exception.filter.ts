import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { SystemLogService } from '../../infrastructure/observability/system-log.service';

interface ErrorBody {
  message: string | string[];
  error?: string;
  [key: string]: unknown;
}

const codeForStatus = (status: number): string => {
  if (status === HttpStatus.BAD_REQUEST) return 'BAD_REQUEST';
  if (status === HttpStatus.UNAUTHORIZED) return 'UNAUTHORIZED';
  if (status === HttpStatus.FORBIDDEN) return 'FORBIDDEN';
  if (status === HttpStatus.NOT_FOUND) return 'NOT_FOUND';
  if (status === HttpStatus.CONFLICT) return 'CONFLICT';
  if (status === HttpStatus.TOO_MANY_REQUESTS) return 'RATE_LIMITED';
  return status >= 500 ? 'INTERNAL_ERROR' : 'HTTP_ERROR';
};

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  constructor(@Optional() private readonly systemLog?: SystemLogService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let body: ErrorBody;
    if (exception instanceof HttpException) {
      const exceptionResponse = exception.getResponse();
      body =
        typeof exceptionResponse === 'string'
          ? { message: exceptionResponse }
          : (exceptionResponse as ErrorBody);
    } else {
      body = { message: 'An unexpected error occurred. Please try again later.' };
      const stack = exception instanceof Error ? exception.stack : String(exception);
      this.logger.error(`Unhandled error for ${request.method} ${request.originalUrl}`, stack);
    }

    this.recordSystemLog(exception, status, body, request, response);

    const retryAfter = body.retryAfter;
    if (typeof retryAfter === 'number') {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    }

    response.status(status).json({
      statusCode: status,
      code: typeof body.code === 'string' ? body.code : codeForStatus(status),
      ...body,
      timestamp: new Date().toISOString(),
      path: request.originalUrl,
    });
  }

  /** 5xx always; 4xx only on auth routes, where "I can't log in / never got
   * the code" support questions start. Validation noise elsewhere is skipped. */
  private recordSystemLog(exception: unknown, status: number, body: ErrorBody, request: Request, response: Response): void {
    if (!this.systemLog) return;
    const path = request.originalUrl.split('?')[0] ?? request.originalUrl;
    const isAuth = /\/auth\//.test(path);
    if (status < 500 && !(isAuth && status >= 400)) return;
    const user = (request as Request & { user?: { id?: number } }).user;
    const requestBody = (request.body ?? {}) as Record<string, unknown>;
    const email = typeof requestBody.email === 'string' ? requestBody.email : null;
    const message = Array.isArray(body.message) ? body.message.join('; ') : String(body.message ?? '');
    const stack = status >= 500 && exception instanceof Error ? exception.stack?.split('\n').slice(0, 12).join('\n') : undefined;
    this.systemLog.record({
      level: status >= 500 ? 'error' : 'warn',
      category: isAuth ? 'auth' : 'http',
      event: status >= 500 ? 'server_error' : `auth_${typeof body.code === 'string' ? body.code.toLowerCase() : codeForStatus(status).toLowerCase()}`,
      message: status >= 500 && exception instanceof Error ? `${exception.name}: ${exception.message}` : message || codeForStatus(status),
      email,
      userId: user?.id ?? null,
      requestId: String(response.getHeader('X-Request-Id') ?? '') || null,
      method: request.method,
      path,
      statusCode: status,
      context: stack ? { stack } : null,
    });
  }
}
