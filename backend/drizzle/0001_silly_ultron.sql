ALTER TABLE "acknowledgements" ADD COLUMN "max_total" integer;--> statement-breakpoint
ALTER TABLE "confirmations" ADD COLUMN "max_total" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "confirmation_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "longest_prep_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "eta_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_confirmation_id_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."confirmations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_confirmation_id_unique" UNIQUE("confirmation_id");--> statement-breakpoint
ALTER TABLE "acknowledgements" ADD CONSTRAINT "acknowledgements_max_total_check" CHECK ("acknowledgements"."max_total" IS NULL OR "acknowledgements"."max_total" >= 0);--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_max_total_check" CHECK ("confirmations"."max_total" IS NULL OR "confirmations"."max_total" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_longest_prep_minutes_check" CHECK ("orders"."longest_prep_minutes" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_eta_minutes_check" CHECK ("orders"."eta_minutes" >= 0);