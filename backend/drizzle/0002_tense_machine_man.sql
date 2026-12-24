CREATE TABLE "gemini_daily_usage" (
	"quota_date" text PRIMARY KEY NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gemini_daily_usage_count_check" CHECK ("gemini_daily_usage"."request_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_daily_messages" (
	"user_id" uuid NOT NULL,
	"quota_date" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_daily_messages_user_id_quota_date_pk" PRIMARY KEY("user_id","quota_date"),
	CONSTRAINT "user_daily_messages_count_check" CHECK ("user_daily_messages"."message_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "user_daily_messages" ADD CONSTRAINT "user_daily_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;