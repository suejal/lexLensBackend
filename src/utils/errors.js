/**
 * Centralized Error Handling
 * Custom error classes and async handler wrapper
 */

/**
 * Base application error class
 */
class AppError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * 400 Bad Request
 */
class BadRequestError extends AppError {
  constructor(message = 'Bad request', code = 'BAD_REQUEST') {
    super(message, 400, code);
  }
}

/**
 * 401 Unauthorized
 */
class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized', code = 'UNAUTHORIZED') {
    super(message, 401, code);
  }
}

/**
 * 403 Forbidden
 */
class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', code = 'FORBIDDEN') {
    super(message, 403, code);
  }
}

/**
 * 404 Not Found
 */
class NotFoundError extends AppError {
  constructor(message = 'Resource not found', code = 'NOT_FOUND') {
    super(message, 404, code);
  }
}

/**
 * 409 Conflict
 */
class ConflictError extends AppError {
  constructor(message = 'Resource conflict', code = 'CONFLICT') {
    super(message, 409, code);
  }
}

/**
 * 422 Unprocessable Entity (Validation Error)
 */
class ValidationError extends AppError {
  constructor(message = 'Validation failed', details = []) {
    super(message, 422, 'VALIDATION_ERROR');
    this.details = details;
  }
}

/**
 * 429 Too Many Requests
 */
class RateLimitError extends AppError {
  constructor(message = 'Too many requests', retryAfter = 60) {
    super(message, 429, 'RATE_LIMITED');
    this.retryAfter = retryAfter;
  }
}

/**
 * Async handler wrapper - eliminates try/catch boilerplate
 * @param {Function} fn - Async route handler function
 * @returns {Function} Wrapped handler with error forwarding
 */
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

/**
 * Global error handler middleware
 */
const errorHandler = (err, req, res, next) => {
  const logger = require('./logger');

  // Log error
  if (err.isOperational) {
    logger.warn(`Operational error: ${err.message}`, { 
      code: err.code, 
      statusCode: err.statusCode,
      path: req.path 
    });
  } else {
    logger.error('Unexpected error:', err);
  }

  // Prepare response
  const statusCode = err.statusCode || 500;
  const response = {
    error: {
      message: err.isOperational ? err.message : 'Internal server error',
      code: err.code || 'INTERNAL_ERROR'
    }
  };

  // Add validation details if present
  if (err.details) {
    response.error.details = err.details;
  }

  // Add retry-after header for rate limiting
  if (err.retryAfter) {
    res.setHeader('Retry-After', err.retryAfter);
  }

  // Ensure exactly requested structure: { success: false, error: { code, message, retryable } }
  const finalResponse = {
    success: false,
    error: {
      code: typeof response.error?.code === 'string' ? response.error.code : 'UNKNOWN',
      message: response.error?.message || 'An unexpected error occurred',
      retryable: statusCode >= 500 || statusCode === 429 || statusCode === 408
    }
  };

  res.status(statusCode).json(finalResponse);
};

module.exports = {
  AppError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  ValidationError,
  RateLimitError,
  asyncHandler,
  errorHandler
};

