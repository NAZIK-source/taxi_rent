-- Откат 011: удаляет только таблицу аватаров (фото владельцев). users и остальные данные не затрагиваются; жёлтый круг с инициалами остаётся.
DROP TABLE IF EXISTS user_avatars;
DELETE FROM schema_migrations WHERE name = '011_user_avatars.sql';
