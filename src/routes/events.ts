import type { FastifyInstance } from "fastify";
import * as sse from "../sse.js";

export default async function eventRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { gid: string } }>("/api/events/:gid", (req, reply) => {
    // SSE は reply.raw に直接書き込むので、Fastify の自動レスポンスを止める。
    reply.hijack();
    sse.subscribe(req.params.gid, reply);
  });
}
