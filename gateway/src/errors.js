// Shared error type. The handler turns any error with {status, code} into a JSON error response.
export class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
