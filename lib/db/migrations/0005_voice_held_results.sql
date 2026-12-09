CREATE TABLE IF NOT EXISTS "voice_held_results" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" varchar NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "chat_id" integer NOT NULL REFERENCES "chats"("id") ON DELETE CASCADE,
  "run_id" integer REFERENCES "runs"("id") ON DELETE SET NULL,
  "session_id" varchar(120) NOT NULL,
  "summary" text NOT NULL,
  "status" varchar(16) DEFAULT 'pending' NOT NULL,
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "voice_held_results_user_status" ON "voice_held_results" ("user_id", "status", "created_at");
