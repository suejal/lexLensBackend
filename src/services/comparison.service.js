/**
 * Contract Comparison Service
 * Compares contracts using semantic similarity and text diff
 */

const diff = require('diff');
const { cosineSimilarity } = require('./embedding.service');
const logger = require('../config/logger');

/**
 * Compare two clauses semantically
 * @param {Object} clause1 - First clause with embedding
 * @param {Object} clause2 - Second clause with embedding
 * @returns {Object} Comparison result
 */
function compareClauses(clause1, clause2) {
  // Calculate semantic similarity
  const similarity = cosineSimilarity(clause1.embedding, clause2.embedding);
  
  // Calculate text diff
  const textDiff = diff.diffWords(clause1.text, clause2.text);
  
  // Count changes
  let additions = 0;
  let deletions = 0;
  let unchanged = 0;
  
  textDiff.forEach(part => {
    const words = part.value.split(/\s+/).length;
    if (part.added) additions += words;
    else if (part.removed) deletions += words;
    else unchanged += words;
  });

  const totalWords = additions + deletions + unchanged;
  const changePercentage = totalWords > 0 
    ? ((additions + deletions) / totalWords) * 100 
    : 0;

  return {
    similarity: similarity,
    changePercentage: Math.round(changePercentage * 10) / 10,
    additions,
    deletions,
    unchanged,
    textDiff: textDiff.map(part => ({
      value: part.value,
      added: part.added || false,
      removed: part.removed || false
    })),
    isSignificantlyDifferent: similarity < 0.7 || changePercentage > 30
  };
}

/**
 * Find matching clauses between two contracts
 * @param {Array} clauses1 - Clauses from first contract
 * @param {Array} clauses2 - Clauses from second contract
 * @returns {Object} Matching results
 */
function findMatchingClauses(clauses1, clauses2) {
  const matches = [];
  const unmatched1 = [];
  const unmatched2 = new Set(clauses2.map((_, i) => i));

  for (let i = 0; i < clauses1.length; i++) {
    const clause1 = clauses1[i];
    let bestMatch = null;
    let bestSimilarity = 0;
    let bestIndex = -1;

    // Find best matching clause in contract 2
    for (let j = 0; j < clauses2.length; j++) {
      if (!unmatched2.has(j)) continue;
      
      const clause2 = clauses2[j];
      const similarity = cosineSimilarity(clause1.embedding, clause2.embedding);

      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestMatch = clause2;
        bestIndex = j;
      }
    }

    // Consider it a match if similarity > 0.5
    if (bestSimilarity > 0.5 && bestMatch) {
      unmatched2.delete(bestIndex);
      
      const comparison = compareClauses(clause1, bestMatch);
      
      matches.push({
        clause1: {
          id: clause1.id,
          position: clause1.position,
          title: clause1.title,
          type: clause1.clause_type,
          text: clause1.text
        },
        clause2: {
          id: bestMatch.id,
          position: bestMatch.position,
          title: bestMatch.title,
          type: bestMatch.clause_type,
          text: bestMatch.text
        },
        comparison
      });
    } else {
      unmatched1.push({
        id: clause1.id,
        position: clause1.position,
        title: clause1.title,
        type: clause1.clause_type,
        text: clause1.text,
        onlyIn: 'contract1'
      });
    }
  }

  // Add remaining unmatched from contract 2
  const unmatchedFromContract2 = Array.from(unmatched2).map(index => ({
    id: clauses2[index].id,
    position: clauses2[index].position,
    title: clauses2[index].title,
    type: clauses2[index].clause_type,
    text: clauses2[index].text,
    onlyIn: 'contract2'
  }));

  return {
    matches,
    unmatched: [...unmatched1, ...unmatchedFromContract2],
    stats: {
      matched: matches.length,
      onlyInContract1: unmatched1.length,
      onlyInContract2: unmatchedFromContract2.length,
      totalClauses1: clauses1.length,
      totalClauses2: clauses2.length
    }
  };
}

/**
 * Generate comparison summary
 * @param {Object} matchResults - Results from findMatchingClauses
 * @returns {Object} Summary statistics
 */
function generateComparisonSummary(matchResults) {
  const { matches, stats } = matchResults;
  
  // Calculate average similarity
  const avgSimilarity = matches.length > 0
    ? matches.reduce((sum, m) => sum + m.comparison.similarity, 0) / matches.length
    : 0;

  // Count significant differences
  const significantDiffs = matches.filter(m => m.comparison.isSignificantlyDifferent).length;

  // Categorize changes by clause type
  const changesByType = {};
  matches.forEach(m => {
    const type = m.clause1.type;
    if (!changesByType[type]) {
      changesByType[type] = { count: 0, avgChange: 0 };
    }
    changesByType[type].count++;
    changesByType[type].avgChange += m.comparison.changePercentage;
  });

  Object.keys(changesByType).forEach(type => {
    changesByType[type].avgChange = 
      Math.round(changesByType[type].avgChange / changesByType[type].count * 10) / 10;
  });

  return {
    overallSimilarity: Math.round(avgSimilarity * 100) / 100,
    matchedClauses: stats.matched,
    unmatchedClauses: stats.onlyInContract1 + stats.onlyInContract2,
    significantDifferences: significantDiffs,
    changesByType,
    recommendation: avgSimilarity > 0.85 
      ? 'Contracts are very similar'
      : avgSimilarity > 0.7 
        ? 'Contracts have notable differences - review recommended'
        : 'Contracts are substantially different - detailed review required'
  };
}

module.exports = {
  compareClauses,
  findMatchingClauses,
  generateComparisonSummary
};

