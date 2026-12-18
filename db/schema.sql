-- 薄肌训练打卡：PostgreSQL schema
-- 由数据库管理员/项目所有者执行一次。运行时连接使用非超级用户账号。
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nickname      varchar(24) NOT NULL,
  password_hash text NOT NULL,
  salt          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_nickname_length CHECK (char_length(nickname) BETWEEN 2 AND 24)
);
CREATE UNIQUE INDEX IF NOT EXISTS users_nickname_lower_uq ON users (lower(nickname));

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  height      numeric(5,2),
  weight      numeric(6,2),
  goal        varchar(24) NOT NULL DEFAULT 'leanGain',
  experience  varchar(24) NOT NULL DEFAULT 'beginner',
  custom_goal varchar(120),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT profile_height_range CHECK (height IS NULL OR height BETWEEN 100 AND 230),
  CONSTRAINT profile_weight_range CHECK (weight IS NULL OR weight BETWEEN 25 AND 300),
  CONSTRAINT profile_goal_allowed CHECK (goal IN ('leanGain','recomp','maintain','fatLoss','custom')),
  CONSTRAINT profile_experience_allowed CHECK (experience IN ('beginner','intermediate','returning'))
);

CREATE TABLE IF NOT EXISTS workout_logs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date         date NOT NULL,
  exercise     varchar(120) NOT NULL,
  weight       varchar(32),
  sets         integer,
  reps         varchar(64),
  notes        varchar(500),
  created_at   timestamptz NOT NULL DEFAULT now(),
  exercise_key varchar(120) NOT NULL,
  completed    boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workout_sets_range CHECK (sets IS NULL OR sets BETWEEN 1 AND 30),
  CONSTRAINT workout_user_date_exercise_uq UNIQUE (user_id, date, exercise_key)
);
CREATE INDEX IF NOT EXISTS workout_logs_user_date_idx ON workout_logs(user_id, date DESC);

CREATE TABLE IF NOT EXISTS body_stats (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date       date NOT NULL,
  weight     numeric(6,2) NOT NULL CHECK (weight BETWEEN 25 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT body_stats_user_date_uq UNIQUE (user_id, date)
);
CREATE INDEX IF NOT EXISTS body_stats_user_date_idx ON body_stats(user_id, date DESC);

CREATE TABLE IF NOT EXISTS default_exercises (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         varchar(120) NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  training_day smallint NOT NULL,
  exercise_key varchar(120) NOT NULL,
  sort_order   integer NOT NULL DEFAULT 0,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT default_exercise_day CHECK (training_day BETWEEN 0 AND 6),
  CONSTRAINT default_exercises_user_day_key_uq UNIQUE(user_id, training_day, exercise_key)
);
CREATE INDEX IF NOT EXISTS default_exercises_user_day_sort_idx ON default_exercises(user_id, training_day, sort_order);

-- 原网页除结构化日志外，还有生活习惯、疲劳、疼痛、历史计划快照等字段。
-- 使用 user_app_state 保持现有前端交互和旧数据形状，不丢失这些内容。
CREATE TABLE IF NOT EXISTS user_app_state (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 对注册/登录做按来源 IP 的轻量限流；只存带密钥的摘要，不存原始 IP。
CREATE TABLE IF NOT EXISTS auth_attempts (
  id           bigserial PRIMARY KEY,
  bucket_hash  char(64) NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_attempts_bucket_time_idx ON auth_attempts(bucket_hash, attempted_at DESC);

-- 纵深防御：所有用户数据表启用并强制 RLS。每个受保护事务首先执行
-- SELECT set_config('app.user_id', '<authenticated UUID>', true)，并且 SQL 仍显式过滤 user_id。
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_profiles','workout_logs','body_stats','default_exercises','user_app_state'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS user_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY user_isolation ON %I USING (user_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid) WITH CHECK (user_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END $$;

-- 保留 auth_attempts / users 为服务端专用表。不要向浏览器提供数据库账号。
