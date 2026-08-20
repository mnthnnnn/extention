/**
 * Cloudflare Worker for mnthnnnn License Server
 * 100% Free Forever on Cloudflare Edge (100,000 requests/day free)
 * Supports Cloudflare D1 (SQL) or Cloudflare KV or external PostgreSQL.
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Health check
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, ts: Date.now() }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: 'Route not handled in standalone worker. Use Vercel Serverless / Node server.' }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  },
};
