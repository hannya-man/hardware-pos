-- RRC Merchandise POS: a customer returns items from a sale. Each return
-- keeps what the customer got back (cash from the drawer, the amount off
-- what they owe, or the same item again), how much, which owner approved it,
-- and the shift and till it was taken at (cash given back leaves that
-- shift's drawer). Returns from before this, without a sale, have no refund.
-- Safe to run more than once, like every file after
-- 20261016000000_security_controls.sql.

alter table public.sales_returns add column if not exists refund_method text;
alter table public.sales_returns add column if not exists refund_amount numeric(12, 2) not null default 0;
alter table public.sales_returns add column if not exists approved_by uuid references public.users (id);
alter table public.sales_returns add column if not exists shift_id uuid references public.shift_logs (id);
alter table public.sales_returns add column if not exists terminal_id text;

alter table public.sales_returns drop constraint if exists sales_returns_refund_method_check;
alter table public.sales_returns add constraint sales_returns_refund_method_check
  check (refund_method in ('cash', 'credit', 'exchange'));

create index if not exists sales_returns_sale_item_idx on public.sales_returns (original_sale_item_id);
create index if not exists sales_returns_shift_idx on public.sales_returns (shift_id);
