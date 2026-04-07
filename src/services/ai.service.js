/**
 * AI Analysis Service
 * Uses Groq for advanced contract analysis
 */

const Groq = require('groq-sdk');
const logger = require('../utils/logger');

// Model configuration — llama-3.1-8b-instant has 131K context window
const AI_MODEL = 'llama-3.1-8b-instant';
// Free-tier Groq limit: 6000 TPM. System prompt ≈ 600 tokens, response ≈ 2000 tokens.
// That leaves ~3400 tokens for input ≈ 10,000 chars.
const MAX_INPUT_CHARS = 10000;

// Initialize Groq client (will be null if no API key)
let groq = null;
let groqKeyValidated = null; // null = untested, true/false = result

/**
 * Extract a human-readable error message from Groq SDK errors
 */
function extractErrorMessage(error) {
  if (typeof error === 'string') return error;
  if (error?.error?.message) return error.error.message;
  if (error?.message && typeof error.message === 'string') return error.message;
  try { return JSON.stringify(error); } catch { return 'Unknown error'; }
}

function getGroqClient() {
  if (!groq && process.env.GROQ_API_KEY) {
    groq = new Groq({
      apiKey: process.env.GROQ_API_KEY
    });
  }
  return groq;
}

/**
 * Summarize a contract using AI
 * @param {string} text - Contract text
 * @returns {Object} Summary with key points
 */
async function summarizeContract(text) {
  const client = getGroqClient();
  
  if (!client) {
    logger.warn('Groq API key not configured, using fallback summarization');
    return fallbackSummarize(text);
  }

  try {
    const response = await client.chat.completions.create({
      model: AI_MODEL,
      messages: [
        {
          role: 'system',
          content: `You are a legal contract analyst. Analyze the contract and provide a structured summary.
Return JSON with these fields:
- overview: 2-3 sentence summary
- parties: array of party names
- contractType: type of contract (NDA, Service Agreement, etc.)
- effectiveDate: date if found
- keyTerms: array of important terms (max 5)
- obligations: array of key obligations (max 5)
- risks: array of potential risks (max 3)`
        },
        {
          role: 'user',
          content: `Analyze this contract:\n\n${text.substring(0, MAX_INPUT_CHARS)}`
        }
      ],
      temperature: 0.3,
      max_tokens: 512,
      response_format: { type: 'json_object' }
    });

    const result = JSON.parse(response.choices[0].message.content);
    logger.info('AI contract summary generated successfully');
    return result;

  } catch (error) {
    logger.error('AI summarization failed: %s', extractErrorMessage(error));
    return fallbackSummarize(text);
  }
}

/**
 * Analyze a specific clause for risks and issues
 * @param {string} clauseText - Clause text
 * @param {string} clauseType - Type of clause
 * @returns {Object} Analysis results
 */
async function analyzeClause(clauseText, clauseType) {
  const client = getGroqClient();

  if (!client) {
    return {
      analysis: 'AI analysis not available',
      suggestions: [],
      riskScore: 5
    };
  }

  try {
    const response = await client.chat.completions.create({
      model: AI_MODEL,
      messages: [
        {
          role: 'system',
          content: `You are a legal expert analyzing a ${clauseType} clause.
Return JSON with:
- analysis: brief analysis of the clause (2-3 sentences)
- suggestions: array of improvement suggestions (max 3)
- riskScore: 1-10 risk level (10 = highest risk)
- concerns: array of specific concerns (max 3)
- isStandard: boolean if this is standard language`
        },
        {
          role: 'user',
          content: clauseText.substring(0, 2000)
        }
      ],
      temperature: 0.3,
      max_tokens: 500,
      response_format: { type: 'json_object' }
    });

    return JSON.parse(response.choices[0].message.content);

  } catch (error) {
    logger.error('AI clause analysis failed: %s', extractErrorMessage(error));
    return {
      analysis: 'Analysis unavailable',
      suggestions: [],
      riskScore: 5
    };
  }
}

/**
 * Generate negotiation suggestions for risky clauses
 * @param {Array} riskyClauses - Array of risky clause objects
 * @returns {Array} Suggestions for each clause
 */
async function generateNegotiationSuggestions(riskyClauses) {
  const client = getGroqClient();

  if (!client || riskyClauses.length === 0) {
    return riskyClauses.map(c => ({
      clauseId: c.id,
      suggestions: ['Consult with legal counsel for specific advice']
    }));
  }

  try {
    const clauseSummaries = riskyClauses.slice(0, 5).map((c, i) => 
      `${i + 1}. [${c.clause_type}]: ${c.text.substring(0, 300)}...`
    ).join('\n\n');

    const response = await client.chat.completions.create({
      model: AI_MODEL,
      messages: [
        {
          role: 'system',
          content: `You are a contract negotiation expert. For each risky clause, provide negotiation suggestions.
Return JSON with array "suggestions" where each item has:
- clauseIndex: number (1-based)
- alternative: suggested alternative language
- negotiationPoints: array of negotiation points (max 2)`
        },
        {
          role: 'user',
          content: `Provide negotiation suggestions for these risky clauses:\n\n${clauseSummaries}`
        }
      ],
      temperature: 0.5,
      max_tokens: 512,
      response_format: { type: 'json_object' }
    });

    const result = JSON.parse(response.choices[0].message.content);
    return result.suggestions || [];

  } catch (error) {
    logger.error('AI negotiation suggestions failed: %s', extractErrorMessage(error));
    return [];
  }
}

/**
 * Fallback summarization when AI is not available
 * Uses simple text analysis
 */
function fallbackSummarize(text) {
  const words = text.split(/\s+/);
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 10);

  // Extract potential party names (capitalized phrases)
  const partyPattern = /(?:between|party|by)\s+([A-Z][A-Za-z\s&,\.]+?)(?:\s+and|\s*,|\s*\()/gi;
  const parties = [];
  let match;
  while ((match = partyPattern.exec(text)) !== null) {
    if (match[1].length < 100) {
      parties.push(match[1].trim());
    }
  }

  // Detect contract type
  let contractType = 'General Agreement';
  const typePatterns = {
    'Non-Disclosure Agreement': /non-disclosure|confidentiality agreement|nda/i,
    'Service Agreement': /service agreement|services agreement/i,
    'Employment Contract': /employment agreement|employment contract/i,
    'Lease Agreement': /lease agreement|rental agreement/i,
    'License Agreement': /license agreement/i
  };

  for (const [type, pattern] of Object.entries(typePatterns)) {
    if (pattern.test(text)) {
      contractType = type;
      break;
    }
  }

  return {
    overview: sentences.slice(0, 2).join('. ').substring(0, 300) + '...',
    parties: [...new Set(parties)].slice(0, 4),
    contractType,
    effectiveDate: null,
    keyTerms: ['Confidentiality', 'Obligations', 'Termination', 'Liability'].filter(
      term => text.toLowerCase().includes(term.toLowerCase())
    ),
    obligations: [],
    risks: [],
    wordCount: words.length,
    aiGenerated: false
  };
}

/**
 * Extract key dates from contract
 * @param {string} text - Contract text
 * @returns {Array} Array of date objects
 */
function extractDates(text) {
  const dates = [];

  // Common date patterns
  const patterns = [
    { regex: /effective\s+(?:date|as of)[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/gi, type: 'effective' },
    { regex: /(?:dated|executed)[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/gi, type: 'execution' },
    { regex: /(?:expires?|expiration)[:\s]+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/gi, type: 'expiration' },
    { regex: /(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/g, type: 'date' }
  ];

  patterns.forEach(({ regex, type }) => {
    let match;
    while ((match = regex.exec(text)) !== null) {
      dates.push({
        type,
        value: match[1],
        context: text.substring(Math.max(0, match.index - 50), match.index + match[0].length + 50)
      });
    }
  });

  return dates.slice(0, 10);
}

/**
 * Calculate overall contract risk score
 * @param {Array} clauses - Array of analyzed clauses
 * @returns {Object} Risk assessment
 */
function calculateContractRisk(clauses) {
  if (!clauses || clauses.length === 0) {
    return { score: 0, level: 'unknown', breakdown: {} };
  }

  const riskCounts = { high: 0, medium: 0, low: 0 };

  clauses.forEach(clause => {
    if (clause.risk_level) {
      riskCounts[clause.risk_level]++;
    }
  });

  // Calculate weighted score (0-100)
  const totalClauses = clauses.length;
  const weightedScore = (
    (riskCounts.high * 100) +
    (riskCounts.medium * 50) +
    (riskCounts.low * 10)
  ) / totalClauses;

  let level = 'low';
  if (weightedScore > 60) level = 'high';
  else if (weightedScore > 30) level = 'medium';

  return {
    score: Math.round(Math.min(weightedScore, 100)),
    level,
    breakdown: riskCounts,
    totalClauses,
    requiresReview: clauses.filter(c => c.requires_review).length
  };
}

/**
 * Full structured contract analysis using AI
 * Returns exactly the new detailed schema the frontend expects
 * @param {string} text - Full contract text
 * @returns {Object} Structured analysis result
 */
async function analyzeContractFull(text, retryCount = 0) {
  const client = getGroqClient();

  if (!client) {
    logger.warn('Groq API key not configured, using fallback analysis');
    return { result: fallbackFullAnalysis(text), truncated: false };
  }

  try {
    const rawLength = text.length;
    const truncatedText = text.substring(0, MAX_INPUT_CHARS);
    const truncated = truncatedText.length < rawLength;

    const messages = [
      {
        role: 'system',
        content: `You are LexLens, a legal contract analyst. Respond with a single valid JSON object only. No markdown, no explanation.

JSON schema:
{"summary":{"headline":"string","overview":"string","contract_type":"string","jurisdiction":"string","duration":"string","effective_date":"string"},"parties":[{"name":"string","role":"string","obligations":["string"]}],"risk_score":{"score":0,"label":"Low Risk|Moderate Risk|High Risk|Critical Risk","reasoning":"string"},"clauses":[{"id":"clause_001","title":"string","original_text":"verbatim from contract","location_hint":"string","category":"Liability|Indemnification|Termination|IP Ownership|Payment|Confidentiality|Non-Compete|Arbitration|Governing Law|Warranties|Force Majeure|Assignment|Other","risk_level":"critical|high|medium|low|positive","risk_level_reason":"string","plain_english":"string","red_flags":["string"],"suggested_revision":"string","negotiation_tip":"string"}],"key_obligations":{"party_a":["string"],"party_b":["string"]},"critical_dates":[{"label":"string","date_or_trigger":"string","consequence":"string"}],"financial_summary":{"amounts_mentioned":["string"],"payment_terms":"string","penalties":["string"]},"overall_verdict":{"recommendation":"Sign|Sign with modifications|Do not sign|Seek legal counsel","reasoning":"string","top_3_concerns":["string"],"top_3_positives":["string"]}}

Rules: Extract only real clauses. original_text must be verbatim. plain_english must have no jargon. Use null for unknown fields. Risk: 0-20=Low, 21-50=Moderate, 51-80=High, 81-100=Critical. "positive" risk_level = favorable clause. Never hallucinate.`
      },
      {
        role: 'user',
        content: `Analyze this contract:\n\n${truncatedText}`
      }
    ];

    if (retryCount > 0) {
      messages.push({
        role: 'user',
        content: 'Return only raw JSON, nothing else.'
      });
    }

    const response = await client.chat.completions.create({
      model: AI_MODEL,
      messages,
      temperature: 0.1,
      max_tokens: 2048,
      response_format: { type: 'json_object' }
    });

    const result = JSON.parse(response.choices[0].message.content);

    // Light validation
    if (!result.summary || !result.overall_verdict || typeof result.risk_score?.score !== 'number') {
      throw new Error('AI response missing required fields');
    }

    result.clauses = result.clauses || [];

    logger.info(`AI full analysis completed: risk_score=${result.risk_score.score}, clauses=${result.clauses.length}`);
    return {
      result,
      truncated
    };

  } catch (error) {
    const msg = extractErrorMessage(error);
    logger.error('AI full analysis failed: %s', msg);

    // If the API key is invalid or rate limited, don't retry — fall back immediately
    const isAuthError = msg.includes('Invalid API Key') || msg.includes('invalid_api_key') || msg.includes('401');
    const isRateLimit = msg.includes('rate_limit') || msg.includes('Rate limit') || msg.includes('429') || msg.includes('413') || msg.includes('Request too large');
    if (isAuthError) {
      logger.warn('Groq API key is invalid or expired — falling back to local analysis');
      return { result: fallbackFullAnalysis(text), truncated: false };
    }
    if (isRateLimit) {
      logger.warn('Groq rate limit exceeded (free tier: 6000 TPM) — falling back to local analysis');
      return { result: fallbackFullAnalysis(text), truncated: false };
    }

    // Retry once on transient/parse failures (with delay)
    if (retryCount < 1) {
      logger.info('Retrying AI analysis after 2s delay...');
      await new Promise(resolve => setTimeout(resolve, 2000));
      return analyzeContractFull(text, retryCount + 1);
    }

    // After retry exhaustion, fall back instead of throwing
    logger.warn('AI analysis failed after retry — falling back to local analysis');
    return { result: fallbackFullAnalysis(text), truncated: false };
  }
}

/**
 * Fallback full analysis when AI is unavailable
 * Returns the same schema the frontend expects so the UI still renders
 */
function fallbackFullAnalysis(text) {
  const fb = fallbackSummarize(text);

  // Detect contract type
  let contractType = fb.contractType || 'General Agreement';

  return {
    summary: {
      headline: `${contractType} — Manual Review Recommended`,
      overview: fb.overview || 'AI analysis is currently unavailable. The contract text was extracted successfully. Please review the document manually or try again later.',
      contract_type: contractType,
      jurisdiction: 'Not specified',
      duration: 'Not specified',
      effective_date: 'Not specified'
    },
    parties: (fb.parties || []).map(name => ({ name, role: 'Party', obligations: [] })),
    risk_score: {
      score: 50,
      label: 'Moderate Risk',
      reasoning: 'AI analysis was not available. A moderate risk score is assigned by default — manual review is strongly recommended.'
    },
    clauses: [],
    key_obligations: { party_a: [], party_b: [] },
    critical_dates: [],
    financial_summary: { amounts_mentioned: [], payment_terms: 'Not analyzed', penalties: [] },
    overall_verdict: {
      recommendation: 'Seek legal counsel',
      reasoning: 'AI-powered analysis could not be completed. We recommend having a legal professional review this contract before signing.',
      top_3_concerns: ['AI analysis unavailable — manual review required'],
      top_3_positives: ['Contract text was successfully extracted for your review']
    },
    _fallback: true
  };
}

module.exports = {
  summarizeContract,
  analyzeClause,
  analyzeContractFull,
  generateNegotiationSuggestions,
  fallbackSummarize,
  fallbackFullAnalysis,
  extractDates,
  calculateContractRisk,
  getGroqClient
};

