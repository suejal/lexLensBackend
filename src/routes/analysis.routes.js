const express = require('express');
const crypto = require('crypto');
const { authenticateToken } = require('../middleware/auth');
const { query } = require('../database/connection');
const { getRedisClient } = require('../config/redis');
const { extractAndClassifyClauses } = require('../services/clause.service');
const { generateEmbedding, formatEmbeddingForDB } = require('../services/embedding.service');
const {
  summarizeContract,
  analyzeContractFull,
  analyzeClause,
  calculateContractRisk,
  extractDates
} = require('../services/ai.service');
const logger = require('../utils/logger');

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

/**
 * POST /api/analysis/:contractId/analyze
 * Trigger full AI analysis of a contract
 */
router.post('/:contractId/analyze', async (req, res) => {
  try {
    const { contractId } = req.params;
    const userId = req.user.userId;

    // Get contract and verify ownership
    const contractResult = await query(
      `SELECT id, extracted_text, status FROM contracts WHERE id = $1 AND user_id = $2`,
      [contractId, userId]
    );

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Contract not found' } });
    }

    const contract = contractResult.rows[0];

    if (!contract.extracted_text) {
      return res.status(400).json({ error: { message: 'Contract text not yet extracted. Please wait for processing to complete.' } });
    }

    // Check Redis cache first
    const textHash = crypto.createHash('sha256').update(contract.extracted_text.trim()).digest('hex');
    let cached = false;
    let analysisResult = null;
    let truncated = false;

    try {
      const redis = getRedisClient();
      if (redis && redis.isOpen) {
        const cachedData = await redis.get(`analysis:${textHash}`);
        if (cachedData) {
          const parsed = JSON.parse(cachedData);
          analysisResult = parsed.result;
          truncated = parsed.truncated || false;
          cached = true;
          logger.info(`Cache HIT for contract ${contractId} (hash: ${textHash.substring(0, 8)})`);
        } else {
          logger.info(`Cache MISS for contract ${contractId} (hash: ${textHash.substring(0, 8)})`);
        }
      }
    } catch (cacheErr) {
      logger.warn('Redis cache check failed, proceeding without cache:', cacheErr.message);
    }

    // Run AI analysis if not cached
    if (!analysisResult) {
      await query(`UPDATE contracts SET status = 'analyzing' WHERE id = $1`, [contractId]);

      const aiResponse = await analyzeContractFull(contract.extracted_text);
      analysisResult = aiResponse.result;
      truncated = aiResponse.truncated;

      // Cache the result in Redis (TTL: 1 hour)
      try {
        const redis = getRedisClient();
        if (redis && redis.isOpen) {
          const ttl = parseInt(process.env.CACHE_TTL_SECONDS) || 3600;
          await redis.setEx(`analysis:${textHash}`, ttl, JSON.stringify({ result: analysisResult, truncated }));
          logger.info(`Cached analysis for contract ${contractId}`);
        }
      } catch (cacheErr) {
        logger.warn('Redis cache write failed:', cacheErr.message);
      }
    }

    // Save into the new dedicated 'analyses' table
    await query(
      `INSERT INTO analyses (
        contract_hash, file_name, contract_type, risk_score, 
        result, truncated, cached_hit, ip_address
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (contract_hash) DO NOTHING`,
      [
         textHash, 
         contract.original_filename || 'Unknown',
         analysisResult.summary?.contract_type || 'Unknown',
         analysisResult.risk_score?.score || 0,
         JSON.stringify(analysisResult),
         truncated,
         cached,
         req.ip
      ]
    ).catch(err => logger.warn('Failed to insert into analyses table, but proceeding:', err.message));

    // Also update classic contract metadata for backward compatibility of GET /summary
    await query(
      `UPDATE contracts SET status = 'analyzed', processed_at = NOW(), metadata = $2 WHERE id = $1`,
      [contractId, JSON.stringify({
        ...analysisResult,
        analyzedAt: new Date().toISOString()
      })]
    );

    res.json({
      success: true,
      analysis_id: contractId,
      cached,
      truncated,
      result: analysisResult
    });

  } catch (error) {
    const errMsg = error?.message || String(error);
    logger.error('Analysis error: %s', errMsg);

    // Strict error response shape requirement
    let errorCode = 'UNKNOWN';
    if (errMsg.includes('AI_ANALYSIS_FAILED') || errMsg.includes('AI Service not available')) errorCode = 'AI_UNAVAILABLE';
    else if (errMsg.includes('rate limit') || errMsg.includes('429')) errorCode = 'RATE_LIMITED';

    res.status(500).json({
      success: false,
      error: {
        code: errorCode,
        message: 'Analysis failed. Please try again later.',
        retryable: true
      }
    });
    // Update status to failed
    try {
      await query(`UPDATE contracts SET status = 'failed' WHERE id = $1`, [req.params.contractId]);
    } catch(e) { /* swallow */ }
  }
});

/**
 * GET /api/analysis/:contractId/summary
 * Get contract analysis summary
 */
router.get('/:contractId/summary', async (req, res) => {
  try {
    const { contractId } = req.params;
    const userId = req.user.userId;

    const result = await query(
      `SELECT id, original_filename, status, metadata, extracted_text, processed_at
       FROM contracts WHERE id = $1 AND user_id = $2`,
      [contractId, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Contract not found' } });
    }

    const contract = result.rows[0];
    const metadata = contract.metadata || {};

    res.json({
      contractId,
      filename: contract.original_filename,
      status: contract.status,
      processedAt: contract.processed_at,
      summary: metadata.summary || null,
      risk_score: metadata.risk_score || null,
      key_parties: metadata.key_parties || [],
      ai_clauses: metadata.ai_clauses || [],
      dates: metadata.dates || [],
      riskAssessment: metadata.riskAssessment || null,
      clauseCount: metadata.clauseCount || 0
    });

  } catch (error) {
    logger.error('Error fetching summary:', error);
    res.status(500).json({ error: { message: 'Failed to fetch summary' } });
  }
});

/**
 * GET /api/analysis/:contractId/export
 * Export analysis as JSON report
 */
router.get('/:contractId/export', async (req, res) => {
  try {
    const { contractId } = req.params;
    const userId = req.user.userId;

    const contractResult = await query(
      `SELECT original_filename, metadata, status, processed_at FROM contracts WHERE id = $1 AND user_id = $2`,
      [contractId, userId]
    );

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Contract not found' } });
    }

    const contract = contractResult.rows[0];
    if (contract.status !== 'analyzed') {
      return res.status(400).json({ error: { message: 'Contract has not been analyzed yet' } });
    }

    const metadata = contract.metadata || {};

    // Get all clauses for full report
    const clausesResult = await query(
      `SELECT id, position, section_number, title, text, clause_type, risk_level, risk_flags, requires_review
       FROM clauses WHERE contract_id = $1 ORDER BY position ASC`,
      [contractId]
    );

    const report = {
      report_type: 'LexLens Contract Analysis Report',
      generated_at: new Date().toISOString(),
      contract: {
        id: contractId,
        filename: contract.original_filename,
        analyzed_at: contract.processed_at,
      },
      summary: metadata.summary || 'No summary available',
      risk_score: metadata.risk_score || 0,
      key_parties: metadata.key_parties || [],
      flagged_clauses: (metadata.ai_clauses || []).filter(c => c.risk_level !== 'low'),
      all_clauses: clausesResult.rows.map(c => ({
        ...c,
        risk_flags: typeof c.risk_flags === 'string' ? JSON.parse(c.risk_flags) : c.risk_flags
      })),
      risk_assessment: metadata.riskAssessment || {},
      dates: metadata.dates || []
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="lexlens-report-${contractId}.json"`);
    res.json(report);

  } catch (error) {
    logger.error('Export failed:', error);
    res.status(500).json({ error: { message: 'Failed to generate report' } });
  }
});

/**
 * GET /api/analysis/:contractId/clause/:clauseId
 * Get AI explanation for a specific clause
 */
router.get('/:contractId/clause/:clauseId', async (req, res) => {
  try {
    const { contractId, clauseId } = req.params;
    const userId = req.user.userId;

    // Verify ownership
    const contractResult = await query(
      `SELECT metadata FROM contracts WHERE id = $1 AND user_id = $2`,
      [contractId, userId]
    );

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Contract not found' } });
    }

    // Get the clause from DB
    const clauseResult = await query(
      `SELECT * FROM clauses WHERE id = $1 AND contract_id = $2`,
      [clauseId, contractId]
    );

    if (clauseResult.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Clause not found' } });
    }

    const clause = clauseResult.rows[0];
    const metadata = contractResult.rows[0].metadata || {};

    // Find matching AI clause data
    const aiClause = (metadata.ai_clauses || []).find(ac => 
      clause.text && ac.text && clause.text.includes(ac.text.substring(0, 50))
    );

    res.json({
      clause: {
        ...clause,
        entities: typeof clause.entities === 'string' ? JSON.parse(clause.entities) : clause.entities,
        risk_flags: typeof clause.risk_flags === 'string' ? JSON.parse(clause.risk_flags) : clause.risk_flags,
        ai_explanation: aiClause?.explanation || null,
        ai_suggested_revision: aiClause?.suggested_revision || null,
        ai_category: aiClause?.category || null
      }
    });

  } catch (error) {
    logger.error('Error fetching clause detail:', error);
    res.status(500).json({ error: { message: 'Failed to fetch clause details' } });
  }
});

module.exports = router;
