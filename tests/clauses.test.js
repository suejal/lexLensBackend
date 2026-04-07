const request = require('supertest');
const { generateTestToken, authHeader } = require('./helpers/testUtils');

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

jest.mock('../src/services/embedding.service', () => ({
  generateEmbedding: jest.fn().mockResolvedValue(Array(384).fill(0.1)),
  parseEmbeddingFromDB: jest.fn().mockReturnValue(Array(384).fill(0.1)),
  cosineSimilarity: jest.fn().mockReturnValue(0.85)
}));

const { query } = require('../src/database/connection');

const express = require('express');  //minimal instance (cluase routes)
const clauseRoutes = require('../src/routes/clause.routes');
const { errorHandler } = require('../src/utils/errors');

const app = express();
app.use(express.json());
app.use('/api/clauses', clauseRoutes);
app.use(errorHandler);

describe('Clause Routes', () => {
  let authToken;

  beforeAll(() => {
    authToken = generateTestToken({ id: 1, email: 'test@example.com', role: 'client' });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/clauses/:contractId', () => {   // GET /api/clauses/:contractId
    it('should get all clauses for a contract', async () => {
      // Mock contract ownership check
      query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
      // Mock clauses fetch
      query.mockResolvedValueOnce({
        rows: [
          { id: 1, contract_id: 1, position: 1, clause_type: 'confidentiality', text: 'Test clause', entities: '[]', risk_flags: '[]' },
          { id: 2, contract_id: 1, position: 2, clause_type: 'termination', text: 'Another clause', entities: '[]', risk_flags: '[]' }
        ]
      });

      const res = await request(app)
        .get('/api/clauses/1')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.clauseCount).toBe(2);
      expect(res.body.clauses).toHaveLength(2);
    });

    it('should return 404 for non-existent contract', async () => {
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app)
        .get('/api/clauses/999')
        .set(authHeader(authToken));

      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/clauses/:contractId/summary', () => {   // GET /api/clauses/:contractId/summary
    it('should get clause summary statistics', async () => {
      query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
      query.mockResolvedValueOnce({
        rows: [{
          total_clauses: '10',
          high_risk_count: '2',
          medium_risk_count: '3',
          low_risk_count: '5',
          requires_review_count: '4',
          total_words: '1500'
        }]
      });
      query.mockResolvedValueOnce({
        rows: [
          { clause_type: 'confidentiality', count: '3' },
          { clause_type: 'termination', count: '2' }
        ]
      });

      const res = await request(app)
        .get('/api/clauses/1/summary')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.statistics).toBeDefined();
      expect(res.body.typeDistribution).toHaveLength(2);
    });
  });

  describe('GET /api/clauses/:contractId/risky', () => {   // GET /api/clauses/:contractId/risky
    it('should get high-risk clauses', async () => {
      query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
      query.mockResolvedValueOnce({
        rows: [
          { id: 1, risk_level: 'high', text: 'Risky clause', risk_flags: '["unlimited_liability"]' }
        ]
      });

      const res = await request(app)
        .get('/api/clauses/1/risky')
        .set(authHeader(authToken));

      expect(res.status).toBe(200);
      expect(res.body.riskyClauseCount).toBe(1);
    });
  });

  describe('POST /api/clauses/search', () => {   // POST /api/clauses/search
    it('should search clauses semantically', async () => {
      query.mockResolvedValueOnce({
        rows: [
          { id: 1, contract_id: 1, position: 1, title: 'Confidentiality', text: 'Test clause about confidentiality', clause_type: 'confidentiality', risk_level: 'low', embedding: '[0.1,0.2]', contract_name: 'test.pdf' }
        ]
      });

      const res = await request(app)
        .post('/api/clauses/search')
        .set(authHeader(authToken))
        .send({ searchQuery: 'confidentiality agreement' });

      expect(res.status).toBe(200);
      expect(res.body.results).toBeDefined();
    });

    it('should reject short search queries', async () => {
      const res = await request(app)
        .post('/api/clauses/search')
        .set(authHeader(authToken))
        .send({ searchQuery: 'ab' });

      expect(res.status).toBe(400);
    });
  });
});