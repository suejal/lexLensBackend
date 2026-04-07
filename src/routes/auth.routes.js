/**
 * Authentication Routes
 * Handles user registration, login, token refresh, and profile management
 */

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../database/connection');
const { authenticateToken } = require('../middleware/auth');
const { validate, schemas } = require('../middleware/validate');
const {
  asyncHandler,
  UnauthorizedError,
  ConflictError,
  NotFoundError,
  BadRequestError
} = require('../utils/errors');
const logger = require('../utils/logger');

const router = express.Router();

// ============================================
// CONSTANTS
// ============================================

const SALT_ROUNDS = 12;
const ACCESS_TOKEN_EXPIRY = process.env.JWT_EXPIRES_IN || '15m';
const REFRESH_TOKEN_EXPIRY_DAYS = 7;

// ============================================
// HELPERS
// ============================================

/**
 * Generate access and refresh tokens
 */
function generateTokens(user) {
  const accessToken = jwt.sign(
    { userId: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRY }
  );

  const refreshToken = crypto.randomBytes(64).toString('hex');
  const refreshTokenExpiry = new Date();
  refreshTokenExpiry.setDate(refreshTokenExpiry.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

  return { accessToken, refreshToken, refreshTokenExpiry };
}

/**
 * Format user response object
 */
function formatUserResponse(user) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    role: user.role,
    createdAt: user.created_at
  };
}

// ============================================
// ROUTES
// ============================================

/**
 * POST /api/auth/register
 * Register a new user
 */
router.post('/register',
  validate(schemas.auth.register),
  asyncHandler(async (req, res) => {
    const { email, password, fullName, role } = req.body;

    // Check if email exists
    const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      throw new ConflictError('Email already registered');
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

    // Generate tokens
    const tempUser = { id: null, email, role };
    const { refreshToken, refreshTokenExpiry } = generateTokens(tempUser);

    // Create user
    const result = await query(
      `INSERT INTO users (email, password_hash, full_name, role, refresh_token, refresh_token_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, full_name, role, created_at`,
      [email, passwordHash, fullName, role, refreshToken, refreshTokenExpiry]
    );

    const user = result.rows[0];

    // Generate access token with actual user ID
    const accessToken = jwt.sign(
      { userId: user.id, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY }
    );

    logger.info(`User registered: ${email}`);

    res.status(201).json({
      message: 'Registration successful',
      user: formatUserResponse(user),
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_EXPIRY
    });
  })
);

/**
 * POST /api/auth/login
 * Authenticate user and return tokens
 */
router.post('/login',
  validate(schemas.auth.login),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    // Find user
    const result = await query(
      'SELECT id, email, password_hash, full_name, role, created_at FROM users WHERE email = $1',
      [email]
    );

    if (result.rows.length === 0) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const user = result.rows[0];

    // Verify password
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      throw new UnauthorizedError('Invalid email or password');
    }

    // Generate tokens
    const { accessToken, refreshToken, refreshTokenExpiry } = generateTokens(user);

    // Store refresh token
    await query(
      'UPDATE users SET refresh_token = $1, refresh_token_expires_at = $2, updated_at = NOW() WHERE id = $3',
      [refreshToken, refreshTokenExpiry, user.id]
    );

    logger.info(`User logged in: ${email}`);

    res.json({
      message: 'Login successful',
      user: formatUserResponse(user),
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_EXPIRY
    });
  })
);

/**
 * POST /api/auth/refresh
 * Refresh access token using refresh token
 */
router.post('/refresh',
  validate(schemas.auth.refreshToken),
  asyncHandler(async (req, res) => {
    const { refreshToken } = req.body;

    // Find user with matching refresh token
    const result = await query(
      `SELECT id, email, full_name, role, refresh_token_expires_at
       FROM users WHERE refresh_token = $1`,
      [refreshToken]
    );

    if (result.rows.length === 0) {
      throw new UnauthorizedError('Invalid refresh token');
    }

    const user = result.rows[0];

    // Check if refresh token is expired
    if (new Date(user.refresh_token_expires_at) < new Date()) {
      throw new UnauthorizedError('Refresh token expired');
    }

    // Generate new tokens
    const tokens = generateTokens(user);

    // Update refresh token in database
    await query(
      'UPDATE users SET refresh_token = $1, refresh_token_expires_at = $2, updated_at = NOW() WHERE id = $3',
      [tokens.refreshToken, tokens.refreshTokenExpiry, user.id]
    );

    res.json({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: ACCESS_TOKEN_EXPIRY
    });
  })
);

/**
 * POST /api/auth/logout
 * Invalidate refresh token
 */
router.post('/logout',
  authenticateToken,
  asyncHandler(async (req, res) => {
    await query(
      'UPDATE users SET refresh_token = NULL, refresh_token_expires_at = NULL WHERE id = $1',
      [req.user.userId]
    );

    logger.info(`User logged out: ${req.user.email}`);

    res.json({ message: 'Logout successful' });
  })
);

/**
 * GET /api/auth/profile
 * Get current user profile
 */
router.get('/profile',
  authenticateToken,
  asyncHandler(async (req, res) => {
    const result = await query(
      'SELECT id, email, full_name, role, created_at, updated_at FROM users WHERE id = $1',
      [req.user.userId]
    );

    if (result.rows.length === 0) {
      throw new NotFoundError('User not found');
    }

    res.json({ user: formatUserResponse(result.rows[0]) });
  })
);

/**
 * PUT /api/auth/profile
 * Update current user profile
 */
router.put('/profile',
  authenticateToken,
  validate(schemas.auth.updateProfile),
  asyncHandler(async (req, res) => {
    const { fullName, email } = req.body;
    const userId = req.user.userId;
    const updates = [];
    const values = [];
    let paramIndex = 1;

    if (fullName) {
      updates.push(`full_name = $${paramIndex++}`);
      values.push(fullName);
    }

    if (email) {
      // Check if new email is already taken
      const existing = await query(
        'SELECT id FROM users WHERE email = $1 AND id != $2',
        [email, userId]
      );
      if (existing.rows.length > 0) {
        throw new ConflictError('Email already in use');
      }
      updates.push(`email = $${paramIndex++}`);
      values.push(email);
    }

    updates.push('updated_at = NOW()');
    values.push(userId);

    const result = await query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${paramIndex}
       RETURNING id, email, full_name, role, created_at, updated_at`,
      values
    );

    logger.info(`User profile updated: ${req.user.email}`);

    res.json({
      message: 'Profile updated',
      user: formatUserResponse(result.rows[0])
    });
  })
);

/**
 * POST /api/auth/change-password
 * Change user password
 */
router.post('/change-password',
  authenticateToken,
  validate(schemas.auth.changePassword),
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.userId;

    // Get current password hash
    const result = await query(
      'SELECT password_hash FROM users WHERE id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      throw new NotFoundError('User not found');
    }

    // Verify current password
    const validPassword = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
    if (!validPassword) {
      throw new BadRequestError('Current password is incorrect');
    }

    // Hash and update new password
    const newPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
    await query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [newPasswordHash, userId]
    );

    // Invalidate all refresh tokens (force re-login)
    await query(
      'UPDATE users SET refresh_token = NULL, refresh_token_expires_at = NULL WHERE id = $1',
      [userId]
    );

    logger.info(`Password changed for user: ${req.user.email}`);

    res.json({ message: 'Password changed successfully' });
  })
);

module.exports = router;

