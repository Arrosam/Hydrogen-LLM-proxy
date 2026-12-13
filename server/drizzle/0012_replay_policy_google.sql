-- ARCH §9.2: providers.replay_policy holds the stored partial replay policy (JSON, null = defaults).
-- The text enums providers.type, providers.alt_endpoints[].type, model_providers.families and
-- request_logs.ingress_format/egress_format gain 'google_generative_ai'. Drizzle text enums have no
-- SQLite CHECK constraint, so that change is TypeScript/zod validation only and needs no statement.
ALTER TABLE `providers` ADD `replay_policy` text;