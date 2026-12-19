import express from 'express';
import { correlationId } from './middleware/correlationId.js';
import { requestLogger } from './middleware/requestLogger.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { rememberBase } from './middleware/rememberBase.js';
import { ipRateLimit } from './middleware/rateLimit.js';
import { healthRouter } from './routes/health.routes.js';
import { authRouter } from './routes/auth.routes.js';
import { eventsRouter } from './routes/events.routes.js';
import { holdsRouter } from './routes/holds.routes.js';
import { baselineRouter } from './baseline/baseline.routes.js';

export const app = express();

app.disable('x-powered-by');
app.use(correlationId);
app.use(requestLogger);
app.use('/health', healthRouter); // health is never rate limited (05 section 10.1)
app.use(ipRateLimit); // per-IP limit: before any work (05 section 1)
app.use(express.json({ limit: '10kb' }));
app.use('/api/auth', rememberBase, authRouter);
app.use('/api/events', rememberBase, eventsRouter);
app.use('/api/holds', rememberBase, holdsRouter);

// BASELINE ONLY (D-24). Delete this line and src/baseline/ in M4.
app.use('/api/baseline', rememberBase, baselineRouter);

app.use(notFound);
app.use(errorHandler); // always last
