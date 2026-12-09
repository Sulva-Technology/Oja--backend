import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { loadConfig } from './config/config';

async function bootstrap() {
  const config = loadConfig(); // throws with a readable list of problems on a bad production config
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true, // payment webhooks are verified against the exact bytes received
    logger: new ConsoleLogger({ json: config.isProduction, colors: !config.isProduction, logLevels: config.isProduction ? ['log', 'warn', 'error'] : ['log', 'warn', 'error', 'debug'] }),
  });
  configureApp(app, config);
  await app.listen(config.port, '0.0.0.0');

  const log = new ConsoleLogger('Bootstrap');
  log.log(`Oja API listening on :${config.port} (${config.nodeEnv}, payments=${config.payment.provider}, mail=${config.mail.provider})`);
  if (config.isProduction && config.payment.paystackSecretKey.startsWith('sk_test_')) log.warn('Paystack TEST key in use — no real money will move.');
}

bootstrap().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
