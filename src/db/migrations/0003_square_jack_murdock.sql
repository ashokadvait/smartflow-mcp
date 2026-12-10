ALTER TABLE "tenants" ADD COLUMN "provider" text DEFAULT 'smartflo' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "myoperator_base_url" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "myoperator_api_token_encrypted" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "myoperator_company_id" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "myoperator_webhook_secret_encrypted" text;