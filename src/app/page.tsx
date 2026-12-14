'use client';

import React, { useState, useEffect, useCallback } from 'react';

interface HealthData {
  status: string;
  server: string;
  uptimeSeconds: number;
  timestamp: string;
  environment: string;
  nodeVersion: string;
  database: {
    status: 'connected' | 'disconnected';
    connected: boolean;
    host: string;
    port: number;
    database: string;
    latencyMs: number;
    error: string | null;
  };
  responseTimeMs: number;
}

export default function BackendStatusPage() {
  const [data, setData] = useState<HealthData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [lastCheck, setLastCheck] = useState<Date>(new Date());
  const [pingHistory, setPingHistory] = useState<number[]>([]);
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);

  const fetchHealth = useCallback(async () => {
    setLoading(true);
    const start = performance.now();
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const json = await res.json();
      const elapsed = Math.round(performance.now() - start);
      setData(json);
      setLastCheck(new Date());
      setPingHistory((prev) => [...prev.slice(-9), elapsed]);
    } catch (err: any) {
      setData({
        status: 'error',
        server: 'active',
        uptimeSeconds: 0,
        timestamp: new Date().toISOString(),
        environment: 'unknown',
        nodeVersion: 'unknown',
        database: {
          status: 'disconnected',
          connected: false,
          host: '127.0.0.1',
          port: 3306,
          database: 'emmmarmotors_staging',
          latencyMs: 0,
          error: err.message || 'Network unreachable'
        },
        responseTimeMs: 0
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHealth();
    const interval = setInterval(fetchHealth, 10000);
    return () => clearInterval(interval);
  }, [fetchHealth]);

  const isServerActive = data?.server === 'active';
  const isDbConnected = data?.database?.connected;

  const copyUrl = (path: string) => {
    const full = typeof window !== 'undefined' ? `${window.location.origin}${path}` : path;
    navigator.clipboard?.writeText(full);
    setCopiedEndpoint(path);
    setTimeout(() => setCopiedEndpoint(null), 2000);
  };

  const formatUptime = (seconds: number) => {
    if (!seconds) return '0s';
    const d = Math.floor(seconds / (3600 * 24));
    const h = Math.floor((seconds % (3600 * 24)) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    parts.push(`${s}s`);
    return parts.join(' ');
  };

  return (
    <div style={styles.container}>
      {/* Background glow effects */}
      <div style={styles.radialGlowTop} />
      <div style={styles.radialGlowBottom} />

      <main style={styles.frame}>
        {/* Frame Top Header */}
        <header style={styles.header}>
          <div style={styles.brandRow}>
            <div style={styles.logoBadge}>
              <span style={{ fontSize: '20px' }}>⚡</span>
            </div>
            <div>
              <div style={styles.brandTitleRow}>
                <h1 style={styles.brandTitle}>EMMMAR MOTORS</h1>
                <span style={styles.apiPill}>API BACKEND</span>
              </div>
              <p style={styles.brandSubtitle}>
                Core Application Server &amp; Database Service Hub
              </p>
            </div>
          </div>

          {/* Master Connection Status Badge */}
          <div style={styles.masterBadgeContainer}>
            <div
              style={{
                ...styles.masterBadge,
                backgroundColor: isDbConnected
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'rgba(239, 68, 68, 0.12)',
                borderColor: isDbConnected
                  ? 'rgba(16, 185, 129, 0.35)'
                  : 'rgba(239, 68, 68, 0.35)',
                color: isDbConnected ? '#34d399' : '#f87171'
              }}
            >
              <span
                style={{
                  ...styles.statusDot,
                  backgroundColor: isDbConnected ? '#10b981' : '#ef4444',
                  boxShadow: isDbConnected
                    ? '0 0 12px #10b981'
                    : '0 0 12px #ef4444'
                }}
              />
              <span style={{ fontWeight: 700, letterSpacing: '0.05em' }}>
                {isDbConnected ? 'ALL SYSTEMS OPERATIONAL' : 'DATABASE ATTENTION NEEDED'}
              </span>
            </div>
          </div>
        </header>

        {/* Status Indicators Grid */}
        <div style={styles.grid}>
          {/* Node Server Card */}
          <div style={styles.card}>
            <div style={styles.cardHeader}>
              <span style={styles.cardIcon}>🖥️</span>
              <div>
                <div style={styles.cardLabel}>APPLICATION SERVER</div>
                <div style={styles.cardValue}>
                  {isServerActive ? 'ACTIVE / ONLINE' : 'OFFLINE'}
                </div>
              </div>
              <span
                style={{
                  ...styles.statusPill,
                  backgroundColor: 'rgba(16, 185, 129, 0.15)',
                  color: '#34d399',
                  borderColor: 'rgba(16, 185, 129, 0.3)'
                }}
              >
                ● Running
              </span>
            </div>

            <div style={styles.statList}>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Framework</span>
                <span style={styles.statVal}>Next.js 15 (App Router)</span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Node Runtime</span>
                <span style={styles.statVal}>{data?.nodeVersion || 'v20+'}</span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Environment</span>
                <span style={styles.statVal}>{data?.environment || 'development'}</span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Server Uptime</span>
                <span style={styles.statVal}>{formatUptime(data?.uptimeSeconds || 0)}</span>
              </div>
            </div>
          </div>

          {/* MySQL Database Card */}
          <div style={styles.card}>
            <div style={styles.cardHeader}>
              <span style={styles.cardIcon}>🗄️</span>
              <div>
                <div style={styles.cardLabel}>MYSQL DATABASE</div>
                <div
                  style={{
                    ...styles.cardValue,
                    color: isDbConnected ? '#34d399' : '#f87171'
                  }}
                >
                  {isDbConnected ? 'CONNECTED' : 'DISCONNECTED'}
                </div>
              </div>
              <span
                style={{
                  ...styles.statusPill,
                  backgroundColor: isDbConnected
                    ? 'rgba(16, 185, 129, 0.15)'
                    : 'rgba(239, 68, 68, 0.15)',
                  color: isDbConnected ? '#34d399' : '#f87171',
                  borderColor: isDbConnected
                    ? 'rgba(16, 185, 129, 0.3)'
                    : 'rgba(239, 68, 68, 0.3)'
                }}
              >
                {isDbConnected ? '● Live Pool' : '✕ Error'}
              </span>
            </div>

            <div style={styles.statList}>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Host &amp; Port</span>
                <span style={styles.statVal}>
                  {data?.database?.host}:{data?.database?.port}
                </span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Database Name</span>
                <span style={styles.statVal}>{data?.database?.database}</span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Query Latency</span>
                <span style={styles.statVal}>
                  {data?.database?.latencyMs !== undefined
                    ? `${data.database.latencyMs} ms`
                    : '--'}
                </span>
              </div>
              <div style={styles.statRow}>
                <span style={styles.statKey}>Pool Engine</span>
                <span style={styles.statVal}>mysql2 / promise pool</span>
              </div>
            </div>

            {data?.database?.error && (
              <div style={styles.errorBox}>
                <span style={{ fontWeight: 600 }}>Connection Warning:</span>{' '}
                {data.database.error}
              </div>
            )}
          </div>
        </div>

        {/* Live Latency & Interactive Ping Bar */}
        <div style={styles.pingBar}>
          <div style={styles.pingInfo}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={styles.pingIcon}>📡</span>
              <span style={{ fontSize: '13px', fontWeight: 600, color: '#e2e8f0' }}>
                Heartbeat &amp; Ping:
              </span>
              <span style={{ fontSize: '13px', fontFamily: "'JetBrains Mono', monospace", color: '#38bdf8' }}>
                {data?.responseTimeMs || 0} ms
              </span>
            </div>
            <span style={{ fontSize: '11px', color: '#64748b' }}>
              Last checked: {lastCheck.toLocaleTimeString()} (auto-refreshes every 10s)
            </span>
          </div>

          <button
            onClick={fetchHealth}
            disabled={loading}
            style={{
              ...styles.refreshBtn,
              opacity: loading ? 0.6 : 1,
              cursor: loading ? 'default' : 'pointer'
            }}
          >
            <span style={{ display: 'inline-block', transform: loading ? 'rotate(180deg)' : 'none', transition: 'transform 0.3s' }}>
              🔄
            </span>
            <span>{loading ? 'Testing...' : 'Test Connection Now'}</span>
          </button>
        </div>

        {/* Registered API Endpoints Directory */}
        <div style={styles.endpointsCard}>
          <div style={styles.endpointsHeader}>
            <div style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.06em', color: '#94a3b8' }}>
              REGISTERED API ROUTES
            </div>
            <div style={{ fontSize: '11px', color: '#64748b' }}>
              Click endpoint to copy full URL
            </div>
          </div>

          <div style={styles.endpointsList}>
            {[
              { method: 'GET', path: '/api/health', desc: 'System & Database Health Check' },
              { method: 'POST', path: '/api/auth/login', desc: 'User & Admin Authentication' },
              { method: 'GET', path: '/api/auth/me', desc: 'Session Verification & Profile' },
              { method: 'POST', path: '/api/auth/webauthn/register/options', desc: 'Biometric Challenge Generator' },
              { method: 'GET', path: '/api/dashboard/overview', desc: 'Account Balances & Metrics' }
            ].map((ep) => (
              <div
                key={ep.path}
                onClick={() => copyUrl(ep.path)}
                style={styles.endpointItem}
                title="Click to copy endpoint URL"
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span
                    style={{
                      ...styles.methodBadge,
                      backgroundColor: ep.method === 'GET' ? 'rgba(56, 189, 248, 0.15)' : 'rgba(52, 211, 153, 0.15)',
                      color: ep.method === 'GET' ? '#38bdf8' : '#34d399'
                    }}
                  >
                    {ep.method}
                  </span>
                  <code style={styles.pathCode}>{ep.path}</code>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={styles.endpointDesc}>{ep.desc}</span>
                  {copiedEndpoint === ep.path ? (
                    <span style={styles.copiedPill}>Copied!</span>
                  ) : (
                    <span style={styles.copyHint}>📋</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Footer */}
        <footer style={styles.footer}>
          <span>Emmmar Motors Microservices Platform</span>
          <span>•</span>
          <span>Security Hardened with WebAuthn &amp; AES Session JWT</span>
          <span>•</span>
          <a
            href="/api/health"
            target="_blank"
            rel="noreferrer"
            style={{ color: '#38bdf8', textDecoration: 'none' }}
          >
            Raw JSON Output →
          </a>
        </footer>
      </main>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '32px 16px',
    backgroundColor: '#070b13',
    position: 'relative',
    overflow: 'hidden',
    boxSizing: 'border-box'
  },
  radialGlowTop: {
    position: 'absolute',
    top: '-150px',
    left: '50%',
    transform: 'translateX(-50%)',
    width: '600px',
    height: '400px',
    background: 'radial-gradient(circle, rgba(14, 165, 233, 0.15) 0%, rgba(7, 11, 19, 0) 70%)',
    pointerEvents: 'none'
  },
  radialGlowBottom: {
    position: 'absolute',
    bottom: '-150px',
    right: '10%',
    width: '500px',
    height: '350px',
    background: 'radial-gradient(circle, rgba(16, 185, 129, 0.1) 0%, rgba(7, 11, 19, 0) 70%)',
    pointerEvents: 'none'
  },
  frame: {
    width: '100%',
    maxWidth: '860px',
    backgroundColor: 'rgba(15, 23, 42, 0.75)',
    backdropFilter: 'blur(20px)',
    border: '1px solid rgba(51, 65, 85, 0.65)',
    borderRadius: '24px',
    boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.05) inset',
    padding: '32px',
    position: 'relative',
    zIndex: 1
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '20px',
    paddingBottom: '24px',
    borderBottom: '1px solid rgba(51, 65, 85, 0.6)'
  },
  brandRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '16px'
  },
  logoBadge: {
    width: '46px',
    height: '46px',
    borderRadius: '14px',
    backgroundColor: 'rgba(14, 165, 233, 0.12)',
    border: '1px solid rgba(56, 189, 248, 0.35)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 0 16px rgba(14, 165, 233, 0.2)'
  },
  brandTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px'
  },
  brandTitle: {
    fontSize: '18px',
    fontWeight: 800,
    letterSpacing: '0.04em',
    color: '#ffffff',
    margin: 0
  },
  apiPill: {
    fontSize: '10px',
    fontWeight: 700,
    letterSpacing: '0.08em',
    padding: '2px 8px',
    borderRadius: '6px',
    backgroundColor: 'rgba(56, 189, 248, 0.15)',
    color: '#38bdf8',
    border: '1px solid rgba(56, 189, 248, 0.3)'
  },
  brandSubtitle: {
    fontSize: '12px',
    color: '#94a3b8',
    margin: '4px 0 0 0'
  },
  masterBadgeContainer: {
    display: 'flex',
    alignItems: 'center'
  },
  masterBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '10px',
    padding: '8px 16px',
    borderRadius: '100px',
    border: '1px solid',
    fontSize: '12px'
  },
  statusDot: {
    width: '8px',
    height: '8px',
    borderRadius: '50%',
    display: 'inline-block'
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
    gap: '20px',
    margin: '24px 0'
  },
  card: {
    backgroundColor: 'rgba(30, 41, 59, 0.5)',
    border: '1px solid rgba(51, 65, 85, 0.6)',
    borderRadius: '18px',
    padding: '20px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between'
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: '16px',
    paddingBottom: '14px',
    borderBottom: '1px solid rgba(51, 65, 85, 0.4)'
  },
  cardIcon: {
    fontSize: '22px'
  },
  cardLabel: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    color: '#94a3b8'
  },
  cardValue: {
    fontSize: '15px',
    fontWeight: 800,
    color: '#f8fafc',
    letterSpacing: '0.02em',
    marginTop: '2px'
  },
  statusPill: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '3px 10px',
    borderRadius: '100px',
    border: '1px solid'
  },
  statList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px'
  },
  statRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    fontSize: '12px'
  },
  statKey: {
    color: '#64748b'
  },
  statVal: {
    color: '#e2e8f0',
    fontFamily: "'JetBrains Mono', monospace",
    fontWeight: 500
  },
  errorBox: {
    marginTop: '14px',
    padding: '10px 12px',
    borderRadius: '10px',
    backgroundColor: 'rgba(239, 68, 68, 0.1)',
    border: '1px solid rgba(239, 68, 68, 0.3)',
    color: '#fca5a5',
    fontSize: '11px',
    lineHeight: 1.4
  },
  pingBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '14px',
    padding: '14px 18px',
    borderRadius: '14px',
    backgroundColor: 'rgba(15, 23, 42, 0.6)',
    border: '1px solid rgba(51, 65, 85, 0.5)',
    marginBottom: '24px'
  },
  pingInfo: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px'
  },
  pingIcon: {
    fontSize: '14px'
  },
  refreshBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 16px',
    borderRadius: '10px',
    backgroundColor: '#052da7',
    color: '#ffffff',
    border: '1px solid rgba(59, 130, 246, 0.4)',
    fontSize: '12px',
    fontWeight: 600,
    fontFamily: 'inherit',
    transition: 'background-color 0.2s, transform 0.1s',
    outline: 'none'
  },
  endpointsCard: {
    backgroundColor: 'rgba(30, 41, 59, 0.4)',
    border: '1px solid rgba(51, 65, 85, 0.5)',
    borderRadius: '18px',
    padding: '20px',
    marginBottom: '20px'
  },
  endpointsHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '14px'
  },
  endpointsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px'
  },
  endpointItem: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '10px 14px',
    borderRadius: '10px',
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    border: '1px solid rgba(51, 65, 85, 0.35)',
    cursor: 'pointer',
    transition: 'background-color 0.15s, border-color 0.15s'
  },
  methodBadge: {
    fontSize: '10px',
    fontWeight: 800,
    padding: '2px 6px',
    borderRadius: '4px',
    fontFamily: "'JetBrains Mono', monospace"
  },
  pathCode: {
    fontSize: '12px',
    fontFamily: "'JetBrains Mono', monospace",
    color: '#f1f5f9'
  },
  endpointDesc: {
    fontSize: '11px',
    color: '#94a3b8'
  },
  copiedPill: {
    fontSize: '10px',
    padding: '2px 6px',
    borderRadius: '4px',
    backgroundColor: 'rgba(16, 185, 129, 0.2)',
    color: '#34d399',
    fontWeight: 700
  },
  copyHint: {
    fontSize: '12px',
    opacity: 0.6
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '12px',
    paddingTop: '20px',
    borderTop: '1px solid rgba(51, 65, 85, 0.4)',
    fontSize: '11px',
    color: '#64748b'
  }
};
