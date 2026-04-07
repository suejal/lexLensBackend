/**
 * Test Utilities
 * Helper functions for API testing
 */

const jwt = require('jsonwebtoken');

/**
 * Generate a valid JWT token for testing
 * @param {Object} user - User data
 * @returns {string} JWT token
 */
function generateTestToken(user = {}) {
  const payload = {
    userId: user.id || 1,
    email: user.email || 'test@example.com',
    role: user.role || 'client'
  };
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1h' });
}

/**
 * Generate test user data
 * @param {Object} overrides - Fields to override
 * @returns {Object} User data
 */
function generateTestUser(overrides = {}) {
  const timestamp = Date.now();
  return {
    email: `test-${timestamp}@example.com`,
    password: 'TestPass123',
    fullName: 'Test User',
    role: 'client',
    ...overrides
  };
}

/**
 * Generate test contract data
 * @param {Object} overrides - Fields to override
 * @returns {Object} Contract data
 */
function generateTestContract(overrides = {}) {
  return {
    filename: 'test-contract.pdf',
    original_filename: 'test-contract.pdf',
    file_path: '/uploads/test-contract.pdf',
    file_type: 'pdf',
    file_size: 1024,
    extracted_text: 'This is a test contract with sample clauses.',
    status: 'uploaded',
    ...overrides
  };
}

/**
 * Wait for a specified time
 * @param {number} ms - Milliseconds to wait
 * @returns {Promise<void>}
 */
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Create auth header with token
 * @param {string} token - JWT token
 * @returns {Object} Headers object
 */
function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

module.exports = {
  generateTestToken,
  generateTestUser,
  generateTestContract,
  wait,
  authHeader
};

