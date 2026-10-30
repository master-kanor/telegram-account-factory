export class ServiceError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function toErrorPayload(err) {
  if (err instanceof ServiceError) {
    return {
      status: err.status,
      body: {
        success: false,
        error: err.code,
        detail: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
  }
  const code = err?.errorMessage || err?.code || 'internal_error';
  return {
    status: 500,
    body: {
      success: false,
      error: String(code),
      detail: err?.message || 'Unexpected registration service error',
    },
  };
}

export function telegramErrorCode(err) {
  return String(err?.errorMessage || err?.message || err || 'UNKNOWN');
}
