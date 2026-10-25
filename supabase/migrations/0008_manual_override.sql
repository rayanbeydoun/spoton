-- =============================================================================
-- Let admin-entered results survive the sync.
--
-- football-data.org's free tier can lag real matches by hours (a finished game
-- still shows IN_PLAY/TIMED with no score). When an admin enters the real result
-- by hand, `manual_override` pins it so the next sync won't overwrite it with the
-- stale feed. Clear it (set false) to hand control back to the feed.
-- =============================================================================

alter table public.fixtures add column if not exists manual_override boolean not null default false;
