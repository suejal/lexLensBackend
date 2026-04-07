const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const Joi = require('joi');
const { authenticateToken } = require('../middleware/auth');
const { upload, handleUploadError } = require('../middleware/upload');
const { query } = require('../database/connection');
const { queueContractExtraction, getJobStatus } = require('../services/queue.service');
const logger = require('../utils/logger');

const router = express.Router();

router.use(authenticateToken);

/**
 * Sanitize text input — strip null bytes and control characters
 * @param {string} text - Raw input text
 * @returns {string} Sanitized text
 */
function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  // Remove null bytes and non-printable control chars (keep newlines, tabs, carriage returns)
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

router.post('/upload', upload.single('contract'), handleUploadError, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { originalname, filename, mimetype, size, path: filePath } = req.file;
    const userId = req.user.userId;

    logger.info(`User ${userId} uploading contract: ${originalname}`);

    const result = await query(
      `INSERT INTO contracts (
        user_id,
        filename,
        original_filename,
        file_path,
        file_type,
        file_size,
        status,
        uploaded_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'uploaded', NOW())
      RETURNING id, filename, original_filename, file_size, status, uploaded_at`,
      [userId, filename, originalname, filePath, mimetype, size]
    );

    const contract = result.rows[0];

    const job = await queueContractExtraction(
      contract.id,
      filePath,
      mimetype,
      userId
    );

    await query(
      `UPDATE contracts SET status = 'processing' WHERE id = $1`,
      [contract.id]
    );

    res.status(201).json({
      message: 'Contract uploaded successfully',
      contract: {
        id: contract.id,
        filename: contract.original_filename,
        size: contract.file_size,
        status: 'processing',
        uploadedAt: contract.uploaded_at
      },
      jobId: job.jobId
    });

  } catch (error) {
    logger.error('Upload failed:', error);
    if (!res.headersSent && !req.timedout) {
      res.status(500).json({
        error: { message: 'Upload failed. Please try again.' }
      });
    }
  }
});

router.get('/', async (req, res) => {
  try {
    const userId = req.user.userId;
    const { status, limit = 50, offset = 0 } = req.query;

    let queryText = `
      SELECT
        id,
        original_filename,
        file_size,
        file_type,
        status,
        uploaded_at,
        processed_at,
        metadata
      FROM contracts
      WHERE user_id = $1
    `;

    const params = [userId];

    if (status) {
      queryText += ` AND status = $${params.length + 1}`;
      params.push(status);
    }

    queryText += ` ORDER BY uploaded_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), parseInt(offset));

    const result = await query(queryText, params);

    const countResult = await query(
      `SELECT COUNT(*) FROM contracts WHERE user_id = $1`,
      [userId]
    );

    res.json({
      contracts: result.rows,
      total: parseInt(countResult.rows[0].count),
      limit: parseInt(limit),
      offset: parseInt(offset)
    });

  } catch (error) {
    logger.error('Failed to list contracts:', error);
    res.status(500).json({
      error: { message: 'Failed to retrieve contracts' }
    });
  }
});

/**
 * GET /api/contracts/:id
 * Get a specific contract by ID
 */
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    const result = await query(
      `SELECT
        id,
        original_filename,
        file_size,
        file_type,
        status,
        uploaded_at,
        processed_at,
        extracted_text,
        metadata
      FROM contracts
      WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Contract not found' });
    }

    const contract = result.rows[0];

    // Get processing job status if exists
    const jobResult = await query(
      `SELECT status, created_at, started_at, completed_at, error
       FROM processing_jobs
       WHERE contract_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [id]
    );

    res.json({
      contract,
      job: jobResult.rows[0] || null
    });

  } catch (error) {
    logger.error('Failed to get contract:', error);
    res.status(500).json({
      error: { message: 'Failed to retrieve contract' }
    });
  }
});

/**
 * DELETE /api/contracts/:id
 * Delete a contract
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // Get contract to delete file
    const contractResult = await query(
      `SELECT file_path FROM contracts WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ error: 'Contract not found' });
    }

    const filePath = contractResult.rows[0].file_path;

    // Delete from database (cascades to related tables)
    await query(
      `DELETE FROM contracts WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );

    // Delete file from disk
    try {
      await fs.unlink(filePath);
      logger.info(`Deleted file: ${filePath}`);
    } catch (fileError) {
      logger.warn(`Failed to delete file ${filePath}:`, fileError.message);
    }

    res.json({ message: 'Contract deleted successfully' });

  } catch (error) {
    logger.error('Failed to delete contract:', error);
    res.status(500).json({
      error: { message: 'Failed to delete contract' }
    });
  }
});

/**
 * GET /api/contracts/:id/status
 * Get processing status of a contract
 */
router.get('/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // Verify ownership
    const contractResult = await query(
      `SELECT status FROM contracts WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );

    if (contractResult.rows.length === 0) {
      return res.status(404).json({ error: 'Contract not found' });
    }

    // Get latest job status
    const jobResult = await query(
      `SELECT
        id,
        job_type,
        status,
        created_at,
        started_at,
        completed_at,
        error,
        result
       FROM processing_jobs
       WHERE contract_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [id]
    );

    res.json({
      contractStatus: contractResult.rows[0].status,
      job: jobResult.rows[0] || null
    });

  } catch (error) {
    logger.error('Failed to get contract status:', error);
    res.status(500).json({
      error: { message: 'Failed to retrieve status' }
    });
  }
});

/**
 * POST /api/contracts/analyze-text
 * Analyze pasted text directly (no file upload)
 */
const analyzeTextSchema = Joi.object({
  text: Joi.string().min(50).max(500000).required()
    .messages({
      'string.min': 'Contract text must be at least 50 characters',
      'string.max': 'Contract text must be less than 500,000 characters',
      'any.required': 'Contract text is required'
    }),
  title: Joi.string().max(255).default('Pasted Contract')
});

router.post('/analyze-text', async (req, res) => {
  try {
    const { error, value } = analyzeTextSchema.validate(req.body);
    if (error) {
      return res.status(400).json({
        error: { message: error.details[0].message, code: 'VALIDATION_ERROR' }
      });
    }

    const sanitizedText = sanitizeText(value.text);
    const userId = req.user.userId;

    // Insert as a contract record with type 'text_paste'
    const result = await query(
      `INSERT INTO contracts (user_id, filename, file_path, original_filename, file_type, file_size, status, extracted_text)
       VALUES ($1, $2, $3, $4, 'text/plain', $5, 'uploaded', $6)
       RETURNING id`,
      [userId, `pasted_text_${Date.now()}.txt`, `/virtual/pasted_text_${Date.now()}.txt`, value.title || 'Pasted Contract', Buffer.byteLength(sanitizedText, 'utf8'), sanitizedText]
    );

    const contractId = result.rows[0].id;

    // Queue for analysis (same pipeline as file uploads)
    await queueContractExtraction(contractId, null, 'text/plain');

    logger.info(`Text paste contract created: ${contractId} by user ${userId}`);

    res.status(201).json({
      message: 'Text submitted for analysis',
      contractId,
      status: 'processing'
    });

  } catch (err) {
    logger.error('Failed to analyze pasted text:', err);
    res.status(500).json({
      error: { message: 'Failed to process text. Try again.' }
    });
  }
});

module.exports = router;
