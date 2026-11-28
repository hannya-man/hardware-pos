-- RRC Merchandise POS: each sale line keeps the unit it was sold by (a
-- dozen, a bag, ...) and what the item cost the store at the time, for the
-- profit on the Sales report. The cost never leaves the server: tills never
-- see it, only the owners' report adds it up. Lines from before this have
-- neither, and show the item's unit and cost as they are now. Safe to run
-- more than once, like every file after 20261016000000_security_controls.sql.

alter table public.sale_items add column if not exists unit_snapshot text;
alter table public.sale_items add column if not exists cost_snapshot numeric(12, 2);
