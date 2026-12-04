// 数据库连接池（全局复用）
require('dotenv').config();
const { Pool } = require('pg');

const isRemote = !!process.env.DATABASE_URL && !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ...(isRemote ? { ssl: { rejectUnauthorized: false } } : {}),
  max: 10,
});

module.exports = pool;
