import { execute } from '@/lib/db';

/**
 * CodedFone catalog schema.
 * Applied automatically (CREATE TABLE IF NOT EXISTS) the first time any
 * CodedFone route runs; the same DDL lives in database/codedfone.sql.
 *
 * Products synced: Buy Numbers (handler_api), Buy Logs/accounts (logs_api),
 * Boost Socials/SMM (smm_api). The USA Numbers API is intentionally NOT used,
 * and United States entries are filtered out of the Buy Numbers country list.
 */
export const CODEDFONE_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS \`cf_settings\` (
    \`id\` TINYINT UNSIGNED NOT NULL PRIMARY KEY DEFAULT 1,
    \`numbers_api_key\` VARCHAR(255) NULL,
    \`logs_api_key\` VARCHAR(255) NULL,
    \`smm_api_key\` VARCHAR(255) NULL,
    \`numbers_markup\` DECIMAL(6,2) NOT NULL DEFAULT 20.00,
    \`logs_markup\` DECIMAL(6,2) NOT NULL DEFAULT 5.00,
    \`smm_markup\` DECIMAL(6,2) NOT NULL DEFAULT 20.00,
    \`auto_sync\` TINYINT(1) NOT NULL DEFAULT 1,
    \`sync_interval_minutes\` INT NOT NULL DEFAULT 60,
    \`last_sync_at\` DATETIME NULL,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_countries\` (
    \`id\` INT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'CodedFone server id',
    \`name\` VARCHAR(120) NOT NULL,
    \`is_active\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'admin toggle',
    \`is_available\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'seen in last sync',
    \`synced_at\` DATETIME NULL,
    INDEX \`idx_cf_countries_name\` (\`name\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_number_services\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`country_id\` INT UNSIGNED NOT NULL,
    \`service_code\` VARCHAR(40) NOT NULL,
    \`name\` VARCHAR(160) NOT NULL,
    \`cost\` DECIMAL(14,2) NULL COMMENT 'provider price NGN',
    \`price\` DECIMAL(14,2) NULL COMMENT 'sell price NGN (cost + markup)',
    \`custom_price\` DECIMAL(14,2) NULL COMMENT 'admin override',
    \`stock\` INT NOT NULL DEFAULT 0,
    \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
    \`is_available\` TINYINT(1) NOT NULL DEFAULT 1,
    \`synced_at\` DATETIME NULL,
    UNIQUE KEY \`uq_cf_num_country_service\` (\`country_id\`, \`service_code\`),
    INDEX \`idx_cf_num_service\` (\`service_code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_log_products\` (
    \`sku\` VARCHAR(80) NOT NULL PRIMARY KEY,
    \`category\` VARCHAR(160) NOT NULL DEFAULT '',
    \`name\` VARCHAR(255) NOT NULL,
    \`description\` TEXT NULL,
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`price\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`custom_price\` DECIMAL(14,2) NULL,
    \`stock\` INT NOT NULL DEFAULT 0 COMMENT '-1 = untracked',
    \`in_stock\` TINYINT(1) NOT NULL DEFAULT 0,
    \`min_qty\` INT NOT NULL DEFAULT 1,
    \`max_qty\` INT NOT NULL DEFAULT 1,
    \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
    \`is_available\` TINYINT(1) NOT NULL DEFAULT 1,
    \`synced_at\` DATETIME NULL,
    INDEX \`idx_cf_logs_category\` (\`category\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_smm_services\` (
    \`sku\` VARCHAR(80) NOT NULL PRIMARY KEY,
    \`category\` VARCHAR(160) NOT NULL DEFAULT '',
    \`name\` VARCHAR(255) NOT NULL,
    \`type\` VARCHAR(60) NOT NULL DEFAULT 'Default',
    \`cost_per_1000\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`price_per_1000\` DECIMAL(14,2) NOT NULL DEFAULT 0,
    \`custom_price_per_1000\` DECIMAL(14,2) NULL,
    \`min_qty\` INT NOT NULL DEFAULT 1,
    \`max_qty\` INT NOT NULL DEFAULT 1,
    \`orderable\` TINYINT(1) NOT NULL DEFAULT 1,
    \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
    \`is_available\` TINYINT(1) NOT NULL DEFAULT 1,
    \`synced_at\` DATETIME NULL,
    INDEX \`idx_cf_smm_category\` (\`category\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_orders\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`user_id\` INT NOT NULL,
    \`product\` ENUM('number','log','smm') NOT NULL,
    \`provider_order_id\` VARCHAR(80) NULL,
    \`request_id\` VARCHAR(64) NULL,
    \`sku\` VARCHAR(80) NULL COMMENT 'log/smm sku or number service code',
    \`country_id\` INT UNSIGNED NULL,
    \`item_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`quantity\` INT NOT NULL DEFAULT 1,
    \`link\` VARCHAR(500) NULL,
    \`phone\` VARCHAR(40) NULL,
    \`code\` VARCHAR(40) NULL,
    \`credentials\` TEXT NULL,
    \`cost\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'charged by provider',
    \`charge\` DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT 'charged to user',
    \`status\` VARCHAR(30) NOT NULL DEFAULT 'pending',
    \`refunded\` TINYINT(1) NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY \`uq_cf_orders_request\` (\`request_id\`),
    INDEX \`idx_cf_orders_user\` (\`user_id\`),
    INDEX \`idx_cf_orders_status\` (\`product\`, \`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`cf_sync_logs\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    \`product\` VARCHAR(20) NOT NULL,
    \`trigger_source\` VARCHAR(20) NOT NULL DEFAULT 'manual',
    \`status\` ENUM('running','success','failed') NOT NULL DEFAULT 'running',
    \`added\` INT NOT NULL DEFAULT 0,
    \`updated\` INT NOT NULL DEFAULT 0,
    \`removed\` INT NOT NULL DEFAULT 0,
    \`skipped\` INT NOT NULL DEFAULT 0,
    \`message\` VARCHAR(500) NULL,
    \`started_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`finished_at\` DATETIME NULL,
    INDEX \`idx_cf_sync_started\` (\`started_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `INSERT IGNORE INTO \`cf_settings\` (\`id\`) VALUES (1)`,
];

/** Columns added after the first release — applied with ALTER, ignoring "already exists". */
export const CODEDFONE_ALTERS: string[] = [
  "ALTER TABLE `cf_log_products` ADD COLUMN `icon_url` VARCHAR(500) NULL AFTER `description`",
  "ALTER TABLE `cf_settings` ADD COLUMN `logs_price_field` VARCHAR(80) NULL AFTER `logs_markup`",
  "ALTER TABLE `cf_settings` ADD COLUMN `svc_api_key` VARCHAR(255) NULL AFTER `logs_price_field`",
  "ALTER TABLE `cf_settings` ADD COLUMN `svc_rate` DECIMAL(14,4) NOT NULL DEFAULT 0 AFTER `svc_api_key`",
  "ALTER TABLE `cf_orders` ADD COLUMN `refund_amount` DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER `refunded`",
  "ALTER TABLE `cf_orders` ADD COLUMN `start_count` INT NULL AFTER `credentials`",
  "ALTER TABLE `cf_orders` ADD COLUMN `remains` INT NULL AFTER `start_count`",
  "ALTER TABLE `cf_orders` ADD COLUMN `error` VARCHAR(255) NULL AFTER `remains`",
  "ALTER TABLE `cf_orders` ADD COLUMN `checked_at` DATETIME NULL AFTER `refund_amount`",
  "ALTER TABLE `cf_orders` ADD COLUMN `expires_at` DATETIME NULL AFTER `checked_at`",
];

let ensured = false;

export async function ensureCodedfoneTables(): Promise<void> {
  if (ensured) return;
  for (const sql of CODEDFONE_TABLES) {
    await execute(sql);
  }
  for (const sql of CODEDFONE_ALTERS) {
    try {
      await execute(sql);
    } catch (err: any) {
      if (err?.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
  // One time only: Buy Accounts markup moves from the old 20% default to 5%
  try {
    await execute('ALTER TABLE `cf_settings` ADD COLUMN `logs_markup_v2` TINYINT(1) NOT NULL DEFAULT 0');
  } catch (err: any) {
    if (err?.code !== 'ER_DUP_FIELDNAME') throw err;
  }
  await execute('UPDATE cf_settings SET logs_markup = 5, logs_markup_v2 = 1 WHERE logs_markup_v2 = 0');
  ensured = true;
}
