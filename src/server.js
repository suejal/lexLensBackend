require('dotenv').config();

// ============================================
// STARTUP ENV CHECK — crash early if misconfigured
// ============================================
function validateEnv() {
  const REQUIRED_ENV = [
    'DATABASE_URL',
    'JWT_SECRET',
    // Fallback to GROQ_API_KEY since that's what we are using based on plan approval
    process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : 'GROQ_API_KEY',
    'NODE_ENV',
    'PORT'
  ];
  const missing = REQUIRED_ENV.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`\n❌ FATAL: Missing required environment variables:\n   ${missing.join('\n   ')}\n`);
    console.error('Server cannot start. Please set these in your .env file.');
    process.exit(1);
  }
}
validateEnv();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const compression = require('compression');
const timeout = require('connect-timeout');

const logger = require('./utils/logger'); //core imports
const { errorHandler, NotFoundError } = require('./utils/errors');
const { connectDatabase, query, pool } = require('./database/connection');
const { connectRedis, getRedisClient } = require('./config/redis');

const authRoutes = require('./routes/auth.routes'); //route imports
const contractRoutes = require('./routes/contract.routes');
const clauseRoutes = require('./routes/clause.routes');
const analysisRoutes = require('./routes/analysis.routes');
const comparisonRoutes = require('./routes/comparison.routes');

const app = express(); app.disable('x-powered-by');
const PORT = process.env.PORT || 5001;


app.use(helmet({ //security
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    }
  }
}));

// Request timeout (60 seconds)
app.use(timeout('60s'));
app.use((req, res, next) => {
  if (!req.timedout) next();
});

app.use(cors({ //cors config
  origin: true, // Dynamically allow the request origin (useful for local network IP testing)
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(morgan('combined', { //req logging
  stream: { write: message => logger.http(message.trim()) },
  skip: (req) => req.path === '/health'
}));

app.use(compression());

app.use(express.json({ limit: '1mb' })); //body parsing
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const createRedisStore = (prefix) => { //redist rate limiting
  try {
    const redis = require('redis');
    const storeClient = redis.createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
    storeClient.connect().catch(err => logger.warn(`Rate limit Redis connect failed (${prefix}):`, err.message));
    return new RedisStore({
      sendCommand: (...args) => storeClient.sendCommand(args),
      prefix: `rl:${prefix}:`
    });
  } catch (err) {
    logger.warn('Redis store unavailable for rate limiting, using in-memory fallback');
    return undefined;
  }
};

// Rate limiting (Global: 100/min per IP)
const apiLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 60 * 1000,
  max: 100, // 100 per minute
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.', retryable: true } },
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/api/', apiLimiter);

// Stricter rate limit for analysis (10 req/min per IP)
const analysisLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_ANALYZE) || 10,
  message: { error: { code: 'RATE_LIMITED', message: 'Analysis rate limit exceeded. Try again in a minute.', retryable: true } },
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/api/analyze', analysisLimiter);
app.use('/api/analysis', analysisLimiter);


app.get('/health', (req, res) => { //health checks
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
    const start = Date.now(); //check db
    await query('SELECT 1');
    health.dependencies.database = {
      status: 'ok',
      responseTime: `${Date.now() - start}ms`
    };
  } catch (err) {
    health.status = 'degraded';
    health.dependencies.database = {
      status: 'error',
      message: err.message
    };
  }

  try {
    const redis = getRedisClient(); //check redist
    if (redis && redis.isOpen) {
      const start = Date.now();
      await redis.ping();
      health.dependencies.redis = {
        status: 'ok',
        responseTime: `${Date.now() - start}ms`
      };
    } else {
      health.dependencies.redis = { status: 'disconnected' };
    }
  } catch (err) {
    health.status = 'degraded';
    health.dependencies.redis = {
      status: 'error',
      message: err.message
    };
  }

  const statusCode = health.status === 'ok' ? 200 : 503;
  res.status(statusCode).json(health);
});


app.use('/api/auth', authRoutes); //api routes
app.use('/api/contracts', contractRoutes);
app.use('/api/clauses', clauseRoutes);
app.use('/api/analysis', analysisRoutes);
app.use('/api/comparison', comparisonRoutes);


// ERROR HANDLING

// 404 handler
app.use((req, res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`));
});

// Global error handler
app.use(errorHandler);

// SERVER STARTUP

async function startServer() {
  try {
    // Connect to database
    try {
      await connectDatabase();
      logger.info('✅ Database connected');
    } catch (err) {
      logger.error('❌ Database connection failed on startup. Server running in degraded mode.');
    }

    // Connect to Redis
    try {
      await connectRedis();
      logger.info('✅ Redis connected');
    } catch (err) {
      logger.warn('⚠️ Redis connection failed. Server starting without Redis (some features may be degraded).');
    }

    // Start server
    const server = app.listen(PORT, () => {
      logger.info(`🚀 LexLens Backend running on port ${PORT}`);
      logger.info(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
      logger.info(`🔗 Health check: http://localhost:${PORT}/health`);
    });

    // Graceful shutdown
    const gracefulShutdown = async (signal) => {
      logger.info(`${signal} received. Shutting down gracefully...`);

      server.close(async () => {
        logger.info('HTTP server closed');

        try {
          // Close database pool
          if (pool) await pool.end();
          logger.info('Database pool closed');

          // Close Redis
          const redis = getRedisClient();
          if (redis) await redis.quit();
          logger.info('Redis connection closed');

          process.exit(0);
        } catch (err) {
          logger.error('Error during shutdown:', err);
          process.exit(1);
        }
      });

      // Force close after 30 seconds
      setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 30000);
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();

module.exports = app; 