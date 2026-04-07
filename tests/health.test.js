const request = require('supertest');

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
const { getRedisClient } = require('../src/config/redis');

const express = require('express'); // minimal instance for health checks
const { errorHandler } = require('../src/utils/errors');

const app = express();


beforeEach(() => {   // mock reset before each test
  getRedisClient.mockReturnValue({
    isOpen: true,
    ping: jest.fn().mockResolvedValue('PONG')
  });
});

app.get('/health', (req, res) => {   // endpoints
  res.json({ 
    status: 'ok', 
    service: 'lexlens-backend',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

app.get('/health/detailed', async (req, res) => {
  const health = {
    status: 'ok',
    service: 'lexlens-backend',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    dependencies: {
      database: { status: 'unknown' },
      redis: { status: 'unknown' }
    }
  };

  try {
    await query('SELECT 1');
    health.dependencies.database = { status: 'ok' };
  } catch (err) {
    health.status = 'degraded';
    health.dependencies.database = { status: 'error', message: err.message };
  }

  try {
    const redis = getRedisClient();
    if (redis && redis.isOpen) {
      await redis.ping();
      health.dependencies.redis = { status: 'ok' };
    } else {
      health.dependencies.redis = { status: 'disconnected' };
    }
  } catch (err) {
    health.status = 'degraded';
    health.dependencies.redis = { status: 'error', message: err.message };
  }

  const statusCode = health.status === 'ok' ? 200 : 503;
  res.status(statusCode).json(health);
});

app.use(errorHandler);

describe('Health Check Endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /health', () => {     // GET /health
    it('should return basic health status', async () => {
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('lexlens-backend');
      expect(res.body.timestamp).toBeDefined();
      expect(res.body.uptime).toBeDefined();
    });
  });



  describe('GET /health/detailed', () => {     // GET /health/detailed
    it('should return detailed health with all dependencies healthy', async () => {
      query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });

      const res = await request(app).get('/health/detailed');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.dependencies.database.status).toBe('ok');
      expect(res.body.dependencies.redis.status).toBe('ok');
    });

    it('should return degraded status when database is down', async () => {
      query.mockRejectedValueOnce(new Error('Connection refused'));

      const res = await request(app).get('/health/detailed');

      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.dependencies.database.status).toBe('error');
    });
  });
}); 