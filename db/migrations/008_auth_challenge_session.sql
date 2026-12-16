-- Этап 1.4: связь использованного challenge с созданной сессией — чтобы потерянный ответ опроса можно было безопасно повторить
-- (пока клиент не выполнил первую ротацию refresh-токена). Только добавление; идемпотентна.
ALTER TABLE auth_challenges ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES auth_sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS auth_challenges_session_idx ON auth_challenges (session_id) WHERE session_id IS NOT NULL;
