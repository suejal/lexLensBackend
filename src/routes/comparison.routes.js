/**
 * Comparison Routes
 * API endpoints for comparing contracts
 */

const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const { query } = require('../database/connection');
const {
  findMatchingClauses,
  generateComparisonSummary
} = require('../services/comparison.service');
const { parseEmbeddingFromDB } = require('../services/embedding.service');
const logger = require('../utils/logger');

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

/**
 * POST /api/comparison/compare
 * Compare two contracts
 */
router.post('/compare', async (req, res) => {
  try {
    const { contractId1, contractId2 } = req.body;
    const userId = req.user.userId;

    if (!contractId1 || !contractId2) {
      return res.status(400).json({
        message: 'Both contractId1 and contractId2 are required'
      });
    }

    if (contractId1 === contractId2) {
      return res.status(400).json({
        message: 'Cannot compare a contract with itself'
      });
    }

    // Verify user owns both contracts
    const contractsResult = await query(
      `SELECT id, original_filename, status FROM contracts
       WHERE id IN ($1, $2) AND user_id = $3`,
      [contractId1, contractId2, userId]
    );

    if (contractsResult.rows.length !== 2) {
      return res.status(404).json({ message: 'One or both contracts not found' });
    }

    // Check both contracts are analyzed
    const unanalyzed = contractsResult.rows.filter(c => c.status !== 'analyzed');
    if (unanalyzed.length > 0) {
      return res.status(400).json({
        message: 'Both contracts must be analyzed before comparison',
        unanalyzedContracts: unanalyzed.map(c => c.id)
      });
    }

    logger.info(`Comparing contracts ${contractId1} and ${contractId2}`);

    // Get clauses for both contracts
    const [clauses1Result, clauses2Result] = await Promise.all([
      query(
        `SELECT id, position, title, text, clause_type, embedding, risk_level
         FROM clauses WHERE contract_id = $1 ORDER BY position`,
        [contractId1]
      ),
      query(
        `SELECT id, position, title, text, clause_type, embedding, risk_level
         FROM clauses WHERE contract_id = $2 ORDER BY position`,
        [contractId2]
      )
    ]);

    // Parse embeddings
    const clauses1 = clauses1Result.rows.map(c => ({
      ...c,
      embedding: parseEmbeddingFromDB(c.embedding)
    }));

    const clauses2 = clauses2Result.rows.map(c => ({
      ...c,
      embedding: parseEmbeddingFromDB(c.embedding)
    }));

    // Find matching clauses
    const matchResults = findMatchingClauses(clauses1, clauses2);
    const summary = generateComparisonSummary(matchResults);

    // Store comparison result
    await query(
      `INSERT INTO comparison_results (
        contract_v1_id, contract_v2_id,
        added_clauses, removed_clauses, modified_clauses,
        change_summary, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (contract_v1_id, contract_v2_id)
      DO UPDATE SET
        added_clauses = EXCLUDED.added_clauses,
        removed_clauses = EXCLUDED.removed_clauses,
        modified_clauses = EXCLUDED.modified_clauses,
        change_summary = EXCLUDED.change_summary
      RETURNING id`,
      [
        contractId1,
        contractId2,
        JSON.stringify(matchResults.unmatched.filter(u => u.onlyIn === 'contract2')),
        JSON.stringify(matchResults.unmatched.filter(u => u.onlyIn === 'contract1')),
        JSON.stringify(matchResults.matches),
        JSON.stringify(summary)
      ]
    );

    res.json({
      contractId1,
      contractId2,
      contract1Name: contractsResult.rows.find(c => c.id == contractId1)?.original_filename,
      contract2Name: contractsResult.rows.find(c => c.id == contractId2)?.original_filename,
      summary,
      matches: matchResults.matches.slice(0, 20), // Limit for response size
      unmatched: matchResults.unmatched,
      stats: matchResults.stats
    });

  } catch (error) {
    logger.error('Comparison failed:', error);
    res.status(500).json({ message: 'Comparison failed', error: error.message });
  }
});

/**
 * GET /api/comparison/history
 * Get comparison history for user
 */
router.get('/history', async (req, res) => {
  try {
    const userId = req.user.userId;
    const { limit = 20, offset = 0 } = req.query;

    const result = await query(
      `SELECT
        cr.id,
        cr.contract_v1_id,
        cr.contract_v2_id,
        c1.original_filename as contract1_name,
        c2.original_filename as contract2_name,
        cr.change_summary,
        cr.created_at
       FROM comparison_results cr
       JOIN contracts c1 ON cr.contract_v1_id = c1.id
       JOIN contracts c2 ON cr.contract_v2_id = c2.id
       WHERE c1.user_id = $1
       ORDER BY cr.created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, parseInt(limit), parseInt(offset)]
    );

    res.json({
      comparisons: result.rows.map(row => ({
        id: row.id,
        contractId1: row.contract_v1_id,
        contractId2: row.contract_v2_id,
        contract1Name: row.contract1_name,
        contract2Name: row.contract2_name,
        summary: row.change_summary,
        createdAt: row.created_at
      })),
      limit: parseInt(limit),
      offset: parseInt(offset)
    });

  } catch (error) {
    logger.error('Failed to get comparison history:', error);
    res.status(500).json({ message: 'Failed to get history' });
  }
});

module.exports = router;

