// Errors carry a machine-readable code; the browser translates it into Arabic or English.
export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const bad = (code, extra) => new HttpError(400, code, extra);
