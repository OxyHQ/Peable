-- oxy:deploy-phase=post
-- Credit reservations (ADR 0027 D6, slice 2), part 2 of 2: validates the events
-- and webhook_endpoints CHECKs 0142 widened NOT VALID. VALIDATE takes SHARE
-- UPDATE EXCLUSIVE, so reads and writes continue while it scans.
ALTER TABLE "events" VALIDATE CONSTRAINT "events_type_check";--> statement-breakpoint
ALTER TABLE "webhook_endpoints" VALIDATE CONSTRAINT "webhook_endpoints_enabled_events_check";
