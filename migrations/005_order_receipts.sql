alter table orders
  add column if not exists receipt_url text,
  add column if not exists receipt_storage_path text,
  add column if not exists receipt_sent_at timestamptz,
  add column if not exists discount numeric(10,2);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('foodie-receipts', 'foodie-receipts', false, 5242880, array['image/png'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
