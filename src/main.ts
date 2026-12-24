import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { assertConfig, config } from './config';
import { setupApp } from './setup';

async function bootstrap() {
  assertConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  setupApp(app);
  await app.listen(config.port);
  const logger = new Logger('Oja');
  logger.log(`Listening on port ${config.port}`);
  if (config.paymentsProvider === 'sandbox') logger.warn('Payments are in sandbox mode: no real money moves');
}

bootstrap().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
