import Fastify from 'fastify';
import cors from '@fastify/cors';
import { ZodError } from 'zod';
import type { Bot } from 'grammy';
import { config } from '../config.js';
import { getListing, getMeta, getPhoto, searchListings } from '../services/listings.js';

export function buildServer(bot?: Bot) {
  const app = Fastify({ logger: false });
  app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Некорректные параметры', details: err.issues });
    console.error(err);
    reply.code(500).send({ error: 'Внутренняя ошибка' });
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => getMeta());
  app.get('/api/listings', async (req) => searchListings(req.query));

  app.get<{ Params: { id: string } }>('/api/listings/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'Некорректный id' });
    const l = await getListing(id, { countView: true });
    if (!l || ['archived', 'blocked', 'draft'].includes(l.status)) return reply.code(404).send({ error: 'Не найдено' });
    const { owner_id: _o, ...pub } = l; // внутренний id владельца наружу не отдаём
    return pub;
  });

  // Фото из Telegram отдаём через наш сервер, чтобы токен бота не попал в браузер.
  app.get<{ Params: { id: string } }>('/api/photos/:id', async (req, reply) => {
    const photo = await getPhoto(Number(req.params.id));
    if (!photo?.tg_file_id || !bot) return reply.code(404).send({ error: 'Не найдено' });
    const file = await bot.api.getFile(photo.tg_file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
    if (!res.ok) return reply.code(502).send({ error: 'Фото недоступно' });
    reply.header('Content-Type', res.headers.get('content-type') ?? 'image/jpeg');
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.send(Buffer.from(await res.arrayBuffer()));
  });

  return app;
}
