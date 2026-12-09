import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import helmet from 'helmet';
import type { ServerOptions } from 'socket.io';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { requestContext } from './common/request-context.middleware';
import { AppConfig } from './config/config';

const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/** Exact-match allowlist (+ localhost outside production). Requests without an Origin (server-to-server, mobile) pass. */
export function originAllowed(config: AppConfig, origin: string | undefined): boolean {
  if (!origin) return true;
  if (config.corsOrigins.includes(origin.replace(/\/$/, ''))) return true;
  return !config.isProduction && LOCALHOST.test(origin);
}

class CorsIoAdapter extends IoAdapter {
  constructor(app: NestExpressApplication, private readonly config: AppConfig) {
    super(app);
  }
  createIOServer(port: number, options?: ServerOptions) {
    return super.createIOServer(port, {
      ...options,
      cors: { origin: (o: string | undefined, cb: (e: Error | null, ok?: boolean) => void) => cb(null, originAllowed(this.config, o)) },
    });
  }
}

/** Everything that makes the app production-shaped. Shared by main.ts and the e2e tests so they can't drift. */
export function configureApp(app: NestExpressApplication, config: AppConfig) {
  app.set('trust proxy', config.trustProxy); // req.ip must be the real client for rate limiting
  app.disable('x-powered-by');
  app.use(requestContext);
  app.use(helmet({ contentSecurityPolicy: config.swaggerEnabled ? false : undefined, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());

  app.enableCors({
    origin: (origin, cb) => cb(null, originAllowed(config, origin)),
    credentials: false, // auth is a Bearer header, never a cookie, so CSRF doesn't apply
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });
  app.useWebSocketAdapter(new CorsIoAdapter(app, config));

  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks(); // finish in-flight requests and close the DB pool on SIGTERM (rolling deploys)

  if (config.swaggerEnabled) {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('Oja Marketplace API').setVersion('1.0').addBearerAuth().build());
    SwaggerModule.setup('api/docs', app, doc);
  }
}
