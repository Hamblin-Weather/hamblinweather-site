import type { APIRoute } from 'astro';
import options from '../data/site-options.json';
export const GET: APIRoute = () => new Response(JSON.stringify(options), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' } });
