-- oxy:deploy-phase=post
-- Validates the submit_type CHECK 0138 added NOT VALID. VALIDATE takes SHARE
-- UPDATE EXCLUSIVE, so reads and writes continue while it scans.
ALTER TABLE "checkout_sessions" VALIDATE CONSTRAINT "checkout_sessions_submit_type_check";
