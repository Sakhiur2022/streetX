-- Trip meter reading entered with an entry (km since the last refill).
-- odometer_km stays the source of truth: it is saved as (odometer at last refill + trip).
alter table public.fuel_logs        add column if not exists trip_km integer check (trip_km >= 0);
alter table public.maintenance_logs add column if not exists trip_km integer check (trip_km >= 0);
alter table public.expenses         add column if not exists trip_km integer check (trip_km >= 0);
alter table public.incidents        add column if not exists trip_km integer check (trip_km >= 0);
