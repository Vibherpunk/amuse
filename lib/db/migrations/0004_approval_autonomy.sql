ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "approval_autonomy" varchar(16) NOT NULL DEFAULT 'standard';
