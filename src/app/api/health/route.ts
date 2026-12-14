import { NextResponse } from 'next/server';
import { getDbPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET() {
  const startTime = Date.now();
  let dbStatus: 'connected' | 'disconnected' = 'disconnected';
  let dbError: string | null = null;
  let dbLatencyMs = 0;

  try {
    const pool = getDbPool();
    const dbStart = Date.now();
    await pool.query('SELECT 1 + 1 AS health');
    dbLatencyMs = Date.now() - dbStart;
    dbStatus = 'connected';
  } catch (err: any) {
    dbError = err.message || 'Failed to connect to MySQL database';
  }

  const totalTimeMs = Date.now() - startTime;

  return NextResponse.json(
    {
      status: dbStatus === 'connected' ? 'active' : 'degraded',
      server: 'active',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      nodeVersion: process.version,
      database: {
        status: dbStatus,
        connected: dbStatus === 'connected',
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT) || 3306,
        database: process.env.DB_NAME || 'emmmarmotors_staging',
        latencyMs: dbLatencyMs,
        error: dbError
      },
      responseTimeMs: totalTimeMs
    },
    {
      status: dbStatus === 'connected' ? 200 : 503,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Access-Control-Allow-Origin': '*'
      }
    }
  );
}
