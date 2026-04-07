const request = require('supertest');
const bcrypt = require('bcryptjs');
const { generateTestUser, generateTestToken, authHeader } = require('./helpers/testUtils');

jest.mock('../src/database/connection', () => ({  //dependency mocking
  query: jest.fn(),
  connectDatabase: jest.fn().mockResolvedValue(true),
  getPool: jest.fn(),
  pool: null
}));

jest.mock('../src/config/redis', () => ({
  connectRedis: jest.fn().mockResolvedValue(true),
  getRedisClient: jest.fn().mockReturnValue({
    isOpen: true,
    ping: jest.fn().mockResolvedValue('PONG'),
    quit: jest.fn().mockResolvedValue(true)
  })
}));

const { query } = require('../src/database/connection');

const express = require('express'); //app instance for testing
const authRoutes = require('../src/routes/auth.routes');
const { errorHandler } = require('../src/utils/errors');

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use(errorHandler);

describe('Auth Routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /api/auth/register', () => {    // POST /api/auth/register
    it('should register a new user successfully', async () => {
      const userData = generateTestUser();
      
      // no existing user
      query.mockResolvedValueOnce({ rows: [] });
      // user creation
      query.mockResolvedValueOnce({
        rows: [{
          id: 1,
          email: userData.email,
          full_name: userData.fullName,
          role: userData.role,
          created_at: new Date()
        }]
      });

      const res = await request(app)
        .post('/api/auth/register')
        .send(userData);

      expect(res.status).toBe(201);
      expect(res.body.message).toBe('Registration successful');
      expect(res.body.user.email).toBe(userData.email);
      expect(res.body.accessToken).toBeDefined();
      expect(res.body.refreshToken).toBeDefined();
    });

    it('should reject duplicate email', async () => {
      const userData = generateTestUser();
      
      // existing user found
      query.mockResolvedValueOnce({ rows: [{ id: 1 }] });

      const res = await request(app)
        .post('/api/auth/register')
        .send(userData);

      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe('Email already registered');
    });

    it('should reject invalid email format', async () => {
      const userData = generateTestUser({ email: 'invalid-email' });

      const res = await request(app)
        .post('/api/auth/register')
        .send(userData);

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should reject weak password', async () => {
      const userData = generateTestUser({ password: 'weak' });

      const res = await request(app)
        .post('/api/auth/register')
        .send(userData);

      expect(res.status).toBe(422);
    });
  });

  describe('POST /api/auth/login', () => {    // POST /api/auth/login
    it('should login with valid credentials', async () => {
      const password = 'TestPass123';
      const passwordHash = await bcrypt.hash(password, 12);

      query.mockResolvedValueOnce({
        rows: [{
          id: 1,
          email: 'test@example.com',
          password_hash: passwordHash,
          full_name: 'Test User',
          role: 'client',
          created_at: new Date()
        }]
      });
      //refresh token update
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password });

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Login successful');
      expect(res.body.accessToken).toBeDefined();
      expect(res.body.refreshToken).toBeDefined();
    });

    it('should reject invalid email', async () => {
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nonexistent@example.com', password: 'TestPass123' });

      expect(res.status).toBe(401);
      expect(res.body.error.message).toBe('Invalid email or password');
    });

    it('should reject invalid password', async () => {
      const passwordHash = await bcrypt.hash('CorrectPass123', 12);
      
      query.mockResolvedValueOnce({
        rows: [{ id: 1, email: 'test@example.com', password_hash: passwordHash, full_name: 'Test', role: 'client' }]
      });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'WrongPassword123' });

      expect(res.status).toBe(401);
    });
  });
});