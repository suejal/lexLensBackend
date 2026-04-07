const { query } = require('../database/connection');
const { extractText, getFileSize } = require('./extraction.service');
const { extractAndClassifyClauses } = require('./clause.service');
const { generateEmbedding, formatEmbeddingForDB } = require('./embedding.service');
const logger = require('../utils/logger');

// Try to create Bull queue — will fail gracefully if Redis is unavailable
let contractQueue = null;
try {
  const Queue = require('bull');
  contractQueue = new Queue('contract-processing', process.env.REDIS_URL || 'redis://localhost:6379', {
    redis: {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
      connectTimeout: 5000,
      family: 4,
      tls: (process.env.REDIS_URL || '').includes('rediss://') ? { rejectUnauthorized: false } : undefined
    }
  });

  contractQueue.on('error', (err) => {
    logger.warn('Bull queue error (will use direct processing): %s', err.message);
  });
} catch (err) {
  logger.warn('Bull queue unavailable — will process contracts directly');
}

/**
 * Core contract processing logic — used by both Bull queue and direct processing
 */
async function processContract(contractId, filePath, fileType, jobId) {
  try {
    logger.info(`Processing contract ${contractId}`);

    // Update job status to processing
    await query(
      `UPDATE processing_jobs
       SET status = 'processing', started_at = NOW()
       WHERE id = $1`,
      [jobId]
    );

    let extraction = { text: '', metadata: {} };

    if (filePath && !filePath.startsWith('/virtual/')) {
      extraction = await extractText(filePath, fileType);
      await query(
        `UPDATE contracts
         SET extracted_text = $1, metadata = $2, status = 'processing', processed_at = NOW()
         WHERE id = $3`,
        [extraction.text, JSON.stringify(extraction.metadata), contractId]
      );
    } else {
      const result = await query(
        `SELECT extracted_text, file_size FROM contracts WHERE id = $1`,
        [contractId]
      );
      if (result.rows.length === 0) throw new Error(`Contract ${contractId} not found`);
      extraction.text = result.rows[0].extracted_text;
      await query(
        `UPDATE contracts SET status = 'processing', processed_at = NOW() WHERE id = $1`,
        [contractId]
      );
    }

    // Extract and classify clauses
    logger.info(`Extracting clauses from contract ${contractId}`);
    const clauses = await extractAndClassifyClauses(extraction.text);

    // Generate embeddings and save clauses
    logger.info(`Saving ${clauses.length} clauses`);
    for (const clause of clauses) {
      try {
        let embeddingStr = null;
        try {
          const embedding = await generateEmbedding(clause.text);
          embeddingStr = formatEmbeddingForDB(embedding);
        } catch (embErr) {
          logger.warn(`Embedding generation skipped for clause ${clause.position}: ${embErr.message}`);
        }

        await query(
          `INSERT INTO clauses
           (contract_id, position, section_number, title, text, clause_type,
            confidence, entities, word_count, risk_level, risk_flags,
            requires_review, embedding, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())`,
          [
            contractId, clause.position, clause.section_number, clause.title,
            clause.text, clause.clause_type, clause.confidence,
            JSON.stringify(clause.entities), clause.word_count, clause.risk_level,
            JSON.stringify(clause.risk_flags), clause.requires_review, embeddingStr
          ]
        );
      } catch (error) {
        logger.error(`Failed to process clause ${clause.position}:`, error);
      }
    }

    // Update contract status to analyzed
    await query(`UPDATE contracts SET status = 'analyzed' WHERE id = $1`, [contractId]);

    // Update job status to completed
    await query(
      `UPDATE processing_jobs
       SET status = 'completed', completed_at = NOW(), result = $1
       WHERE id = $2`,
      [
        JSON.stringify({
          success: true,
          textLength: extraction.text.length,
          pages: extraction.metadata?.pages || null,
          wordCount: extraction.metadata?.wordCount || extraction.text.split(/\s+/).length,
          clauseCount: clauses.length
        }),
        jobId
      ]
    );

    logger.info(`Successfully processed contract ${contractId} with ${clauses.length} clauses`);
    return { success: true, contractId, clauseCount: clauses.length };

  } catch (error) {
    logger.error(`Failed to process contract ${contractId}:`, error);
    await query(`UPDATE contracts SET status = 'failed', processed_at = NOW() WHERE id = $1`, [contractId]);
    await query(
      `UPDATE processing_jobs SET status = 'failed', completed_at = NOW(), error = $1 WHERE id = $2`,
      [error.message, jobId]
    );
    throw error;
  }
}

// Register Bull queue processor if available
if (contractQueue) {
  contractQueue.process('extract-text', async (job) => {
    return processContract(job.data.contractId, job.data.filePath, job.data.fileType, job.data.jobId);
  });
}

/**
 * Add contract to processing queue, or process directly if Redis is unavailable
 */
async function queueContractExtraction(contractId, filePath, fileType, userId) {
  // Create job record in database
  const jobResult = await query(
    `INSERT INTO processing_jobs (contract_id, job_type, status, created_at)
     VALUES ($1, 'extraction', 'pending', NOW())
     RETURNING id`,
    [contractId]
  );
  const jobId = jobResult.rows[0].id;

  // Try Bull queue first
  if (contractQueue) {
    try {
      const job = await Promise.race([
        contractQueue.add('extract-text', {
          contractId, filePath, fileType, userId, jobId
        }, {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: false,
          removeOnFail: false
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Queue timeout')), 5000))
      ]);

      logger.info(`Queued contract ${contractId} for extraction (Job ID: ${job.id})`);
      return { jobId, queueJobId: job.id };
    } catch (err) {
      logger.warn('Bull queue unavailable (%s) — processing contract %s directly', err.message, contractId);
    }
  }

  // Fallback: process directly (non-blocking — fire and forget)
  logger.info(`Processing contract ${contractId} directly (no Redis queue)`);
  processContract(contractId, filePath, fileType, jobId).catch(err => {
    logger.error('Direct processing failed for contract %s: %s', contractId, err.message);
  });

  return { jobId, queueJobId: null };
}

/**
 * Get job status
 */
async function getJobStatus(jobId) {
  try {
    const result = await query(
      `SELECT * FROM processing_jobs WHERE id = $1`,
      [jobId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return result.rows[0];
  } catch (error) {
    logger.error('Failed to get job status:', error);
    throw error;
  }
}

/**
 * Clean up old completed jobs (older than 7 days)
 */
async function cleanupOldJobs() {
  try {
    const result = await query(
      `DELETE FROM processing_jobs 
       WHERE status IN ('completed', 'failed') 
       AND completed_at < NOW() - INTERVAL '7 days'
       RETURNING id`
    );

    logger.info(`Cleaned up ${result.rowCount} old jobs`);
    return result.rowCount;
  } catch (error) {
    logger.error('Failed to cleanup old jobs:', error);
    throw error;
  }
}

// Event listeners for queue (only if available)
if (contractQueue) {
  contractQueue.on('completed', (job, result) => {
    logger.info(`Job ${job.id} completed:`, result);
  });

  contractQueue.on('failed', (job, err) => {
    logger.error(`Job ${job.id} failed:`, err.message);
  });
}

module.exports = {
  contractQueue,
  queueContractExtraction,
  getJobStatus,
  cleanupOldJobs
};

