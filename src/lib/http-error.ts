export interface ErrorDetail {
  field: string;
  message: string;
}

/**
 * Expected HTTP failure. The error handler serializes it as
 * `{ error: { code, message, details? } }`.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: ErrorDetail[];

  constructor(status: number, code: string, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, HttpError.prototype);
  }
}

export function unauthenticated(
  message = "Sign in to continue.",
  code = "UNAUTHENTICATED",
): HttpError {
  return new HttpError(401, code, message);
}

export function forbidden(
  message = "You do not have permission to perform this action.",
  code = "FORBIDDEN",
): HttpError {
  return new HttpError(403, code, message);
}

export function notFound(
  message = "The requested record could not be found.",
  code = "NOT_FOUND",
): HttpError {
  return new HttpError(404, code, message);
}

export function conflict(message: string, code: string): HttpError {
  return new HttpError(409, code, message);
}

export function validationError(details: ErrorDetail[]): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Please review the submitted details.",
    details,
  );
}
