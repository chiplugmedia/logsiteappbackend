import mysql from 'mysql2/promise';

let pool: mysql.Pool | null = null;

export function getDbPool(): mysql.Pool {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT) || 3306,
      user: process.env.DB_USER ?? 'root',
      password: process.env.DB_PASSWORD ?? '',
      database: process.env.DB_NAME || 'emmmarmotors_staging',
      waitForConnections: true,
      connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0
    });
  }
  return pool;
}

function handleDbError(err: any): never {
  if (err.code === 'ECONNREFUSED' || err.code === 'EACCES') {
    throw new Error(
      `Database connection failed: Cannot connect to MySQL server at ${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 3306}. Please ensure your MySQL service (e.g. XAMPP/WAMP) is running.`
    );
  }
  if (err.code === 'ER_ACCESS_DENIED_ERROR') {
    throw new Error(
      `Database access denied for user "${process.env.DB_USER}". Please verify DB_USER and DB_PASSWORD in backend/.env.`
    );
  }
  if (err.code === 'ER_BAD_DB_ERROR') {
    throw new Error(
      `Database "${process.env.DB_NAME}" does not exist. Please check DB_NAME in backend/.env.`
    );
  }
  throw err;
}

/**
 * Executes a parameterized SQL query using mysql2/promise
 */
export async function query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  try {
    const p = getDbPool();
    const [rows] = await p.execute(sql, params);
    return rows as T[];
  } catch (err) {
    handleDbError(err);
  }
}

/**
 * Fetches a single record from SQL query
 */
export async function queryRow<T = any>(sql: string, params: any[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params);
  if (!rows || rows.length === 0) return null;
  return rows[0];
}

/**
 * Executes a write/mutation query (INSERT, UPDATE, DELETE)
 */
export async function execute(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  try {
    const p = getDbPool();
    const [result] = await p.execute(sql, params);
    return result as mysql.ResultSetHeader;
  } catch (err) {
    handleDbError(err);
  }
}

/**
 * Manages an atomic multi-step database transaction
 */
export async function withTransaction<T>(
  callback: (connection: mysql.PoolConnection) => Promise<T>
): Promise<T> {
  const p = getDbPool();
  const connection = await p.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

