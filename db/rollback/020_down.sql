-- Откат 020: данные компаний и филиалов будут потеряны; объявления остаются без привязки к точке выдачи.
DROP INDEX IF EXISTS listings_branch_idx;
ALTER TABLE listings DROP COLUMN IF EXISTS branch_id;
DROP TABLE IF EXISTS company_branches;
DROP TABLE IF EXISTS companies;
DELETE FROM schema_migrations WHERE name = '020_companies.sql';
