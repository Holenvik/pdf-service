import Fastify from 'fastify';
import { chromium, type Browser } from 'playwright';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT ?? 3000);
const UPSTREAM_ORIGIN =
  process.env.UPSTREAM_ORIGIN ?? 'https://api.workhere.ru';
const RESUME_PATH = '/api/user/download-html-resume';
const MAX_CONCURRENT_RENDERS = Number(process.env.MAX_CONCURRENT_RENDERS ?? 2);

const app = Fastify({ logger: true });

let browser: Browser | null = null;

let active = 0;
const queue: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT_RENDERS) {
    active += 1;
    return;
  }

  await new Promise<void>((resolve) => queue.push(resolve));
  active += 1;
}

function release(): void {
  active = Math.max(0, active - 1);
  const next = queue.shift();
  if (next) next();
}

async function getBrowser(): Promise<Browser> {
  if (browser) return browser;

  browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  return browser;
}

function first(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function requiredInt(query: Record<string, unknown>, key: string): number {
  const raw = first(query[key]);
  const parsed = raw ? Number(raw) : NaN;

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }

  return parsed;
}

function passthrough(
  query: Record<string, unknown>,
  key: string,
  fallback: string
): string {
  return first(query[key]) ?? fallback;
}

function buildUpstreamUrl(query: Record<string, unknown>): string {
  const employerId = requiredInt(query, 'employerId');
  const userId = requiredInt(query, 'userId');

  const url = new URL(UPSTREAM_ORIGIN);
  url.pathname = RESUME_PATH;

  url.searchParams.set('employerId', String(employerId));
  url.searchParams.set('userId', String(userId));

  url.searchParams.set('format', passthrough(query, 'format', 'pdf'));
  url.searchParams.set('withPhone', passthrough(query, 'withPhone', '1'));
  url.searchParams.set('withEmail', passthrough(query, 'withEmail', '0'));
  url.searchParams.set('withComments', passthrough(query, 'withComments', '1'));

  return url.toString();
}

app.get('/healthz', async () => ({ ok: true }));

app.get('/v1/resume.pdf', async (req, reply) => {
  let ctx: Awaited<ReturnType<Browser['newContext']>> | null = null;

  let page: Awaited<
    ReturnType<Awaited<ReturnType<Browser['newContext']>>['newPage']>
  > | null = null;

  try {
    const query = (req.query ?? {}) as Record<string, unknown>;

    const upstreamUrl = buildUpstreamUrl(query);

    const waitUntil = passthrough(query, 'waitUntil', 'networkidle') as
      | 'load'
      | 'domcontentloaded'
      | 'networkidle';

    const timeoutMs = Number(passthrough(query, 'timeoutMs', '45000'));
    const postLoadDelayMs = Number(passthrough(query, 'postLoadDelayMs', '0'));

    await acquire();

    const currentBrowser = await getBrowser();

    ctx = await currentBrowser.newContext({
      locale: 'ru-RU',
      timezoneId: 'Europe/Warsaw',
      viewport: {
        width: 1280,
        height: 720,
      },
      screen: {
        width: 1280,
        height: 720,
      },
      deviceScaleFactor: 1,
    });

    page = await ctx.newPage();

    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);

    await page.goto(upstreamUrl, { waitUntil });

    if (postLoadDelayMs > 0) {
      await page.waitForTimeout(postLoadDelayMs);
    }

    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: '24px',
        bottom: '24px',
        left: '32px',
        right: '32px',
      },
    });

    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Disposition', 'inline; filename="resume.pdf"');

    return reply.send(pdf);
  } catch (error) {
    req.log.error(error);
    reply.code(400);
    return {
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  } finally {
    if (page) {
      await page.close().catch(() => undefined);
    }

    if (ctx) {
      await ctx.close().catch(() => undefined);
    }

    release();
  }
});

async function shutdown(): Promise<void> {
  try {
    await app.close();
  } catch {
    // ignore
  }

  try {
    await browser?.close();
  } catch {
    // ignore
  }

  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({
  port: PORT,
  host: '0.0.0.0',
});
