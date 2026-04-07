/**
 * Request Validation Middleware
 * Joi-based validation for API requests
 */

const Joi = require('joi');
const { ValidationError } = require('../utils/errors');

/**
 * Create validation middleware for request body, query, or params
 * @param {Object} schema - Joi schema object with body, query, params keys
 * @returns {Function} Express middleware
 */
const validate = (schema) => {
  return (req, res, next) => {
    const validationErrors = [];

    // Validate each part of the request
    ['body', 'query', 'params'].forEach((key) => {
      if (schema[key]) {
        const { error, value } = schema[key].validate(req[key], {
          abortEarly: false,
          stripUnknown: true
        });

        if (error) {
          error.details.forEach((detail) => {
            validationErrors.push({
              field: detail.path.join('.'),
              message: detail.message,
              type: detail.type
            });
          });
        } else {
          req[key] = value; // Replace with validated/sanitized values
        }
      }
    });

    if (validationErrors.length > 0) {
      return next(new ValidationError('Validation failed', validationErrors));
    }

    next();
  };
};

// ============================================
// COMMON SCHEMAS
// ============================================

const schemas = {
  // Auth schemas
  auth: {
    register: {
      body: Joi.object({
        email: Joi.string().email().lowercase().trim().required(),
        password: Joi.string().min(8).max(128)
          .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
          .message('Password must contain uppercase, lowercase, and number')
          .required(),
        fullName: Joi.string().min(2).max(100).trim().required(),
        role: Joi.string().valid('client', 'lawyer').default('client')
      })
    },
    login: {
      body: Joi.object({
        email: Joi.string().email().lowercase().trim().required(),
        password: Joi.string().required()
      })
    },
    refreshToken: {
      body: Joi.object({
        refreshToken: Joi.string().required()
      })
    },
    changePassword: {
      body: Joi.object({
        currentPassword: Joi.string().required(),
        newPassword: Joi.string().min(8).max(128)
          .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
          .message('Password must contain uppercase, lowercase, and number')
          .required()
      })
    },
    updateProfile: {
      body: Joi.object({
        fullName: Joi.string().min(2).max(100).trim(),
        email: Joi.string().email().lowercase().trim()
      }).min(1)
    }
  },

  // Contract schemas
  contract: {
    list: {
      query: Joi.object({
        status: Joi.string().valid('uploaded', 'processing', 'analyzing', 'analyzed', 'failed'),
        limit: Joi.number().integer().min(1).max(100).default(50),
        offset: Joi.number().integer().min(0).default(0)
      })
    },
    getById: {
      params: Joi.object({
        id: Joi.number().integer().positive().required()
      })
    }
  },

  // Clause schemas
  clause: {
    search: {
      body: Joi.object({
        searchQuery: Joi.string().min(3).max(500).required(),
        contractId: Joi.number().integer().positive(),
        clauseType: Joi.string().max(100),
        limit: Joi.number().integer().min(1).max(50).default(10)
      })
    },
    getByContractId: {
      params: Joi.object({
        contractId: Joi.number().integer().positive().required()
      })
    }
  },

  // Comparison schemas
  comparison: {
    compare: {
      body: Joi.object({
        contractId1: Joi.number().integer().positive().required(),
        contractId2: Joi.number().integer().positive().required()
      })
    },
    history: {
      query: Joi.object({
        limit: Joi.number().integer().min(1).max(100).default(20),
        offset: Joi.number().integer().min(0).default(0)
      })
    }
  },

  // Analysis schemas
  analysis: {
    analyze: {
      params: Joi.object({
        contractId: Joi.number().integer().positive().required()
      })
    }
  }
};

module.exports = {
  validate,
  schemas
};

