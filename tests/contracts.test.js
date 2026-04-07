const request = require('supertest');
const { generateTestToken, generateTestContract, authHeader } = require('./helpers/testUtils');

jest.mock('../src/database/connection', () => ({ //dependency mocking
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

jest.mock('../src/services/queue.service', () => ({
  queueContractExtraction: jest.fn().mockResolvedValue({ jobId: 'test-job-123' }),
  getJobStatus: jest.fn().mockResolvedValue({ status: 'completed' })
}));

jest.mock('../src/middleware/upload', () => ({
  upload: {
    single: jest.fn().mockReturnValue((req, res, next) => {
      req.file = {
        originalname: 'test.pdf',
        filename: 'test-123.pdf',
        mimetype: 'application/pdf',
        size: 1024,
        path: '/uploads/test-123.pdf'
      };
      next();
    })
  },
  handleUploadError: (err, req, res, next) => next()
}));

const { query } = require('../src/database/connection');

const express = require('express');  //app instance for testing
const contractRoutes = require('../src/routes/contract.routes');
const { errorHandler } = require('../src/utils/errors');

const app = express();
app.use(express.json());
app.use('/api/contracts', contractRoutes);
app.use(errorHandler);

describe('Contract Routes', () => {
  let authToken;

  beforeAll(() => {
    authToken = generateTestToken({ id: 1, email: 'test@example.com', role: 'client' });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/contracts', () => {    // GET /api/contracts
    it('should list user contracts', async () => {
      const contracts = [
        { id: 1, original_filename: 'contract1.pdf', status: 'analyzed' },
        { id: 2, original_filename: 'contract2.pdf', status: 'processing' }
      ];

      query.mockResolvedValueOnce({ rows: contracts });
      query.mockResolvedValueOnce({ rows: [{ count: '2' }] });

      const res = await request(app)
        .get('/api/contracts')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.contracts).toHaveLength(2);
      expect(res.body.total).toBe(2);
    });

    it('should filter by status', async () => {
      query.mockResolvedValueOnce({ rows: [{ id: 1, status: 'analyzed' }] });
      query.mockResolvedValueOnce({ rows: [{ count: '1' }] });

      const res = await request(app)
        .get('/api/contracts?status=analyzed')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('AND status ='),
        expect.arrayContaining(['analyzed'])
      );
    });

    it('should require authentication', async () => {
      const res = await request(app)
        .get('/api/contracts');

      expect(res.status).toBe(401);
    });
  });

  describe('GET /api/contracts/:id', () => {    // GET /api/contracts/:id
    it('should get a specific contract', async () => {
      const contract = { id: 1, original_filename: 'test.pdf', status: 'analyzed' };
      
      query.mockResolvedValueOnce({ rows: [contract] });
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .get('/api/contracts/1')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.contract.id).toBe(1);
    });

    it('should return 404 for non-existent contract', async () => {
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .get('/api/contracts/999')
        .set(authHeader(authToken));

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /api/contracts/:id', () => {    // DELETE /api/contracts/:id
    it('should delete a contract', async () => {
      query.mockResolvedValueOnce({ rows: [{ file_path: '/uploads/test.pdf' }] });
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .delete('/api/contracts/1')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Contract deleted successfully');
    });
  });
});