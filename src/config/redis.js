const redis = require('redis');
const logger = require('../utils/logger');

let redisClient;

const connectRedis = async () => {
  try {
    redisClient = redis.createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      socket: {
        family: 4,
        tls: (process.env.REDIS_URL || '').includes('rediss://'),
        rejectUnauthorized: false,
        connectTimeout: 5000,
        reconnectStrategy: (retries) => {
          if (retries > 3) {
            logger.warn('Redis reconnect limit reached — running without Redis');
            return false; // stop reconnecting
          }
          return Math.min(retries * 500, 3000);
        }
      }
    });

    redisClient.on('error', (err) => {
      logger.error('Redis Client Error: %s', err.message || err);
    });

    redisClient.on('connect', () => {
      logger.info('Redis client connected');
    });

    await redisClient.connect();
    return redisClient;
  } catch (error) {
    logger.error('Redis connection failed:', error);
    throw error;
  }
};

const getRedisClient = () => {
  return redisClient || null;
};

module.exports = {
  connectRedis,
  getRedisClient
};

