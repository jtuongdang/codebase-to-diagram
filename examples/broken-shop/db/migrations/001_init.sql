create table customers (
  id uuid primary key,
  name text not null
);
create table orders (
  id uuid primary key,
  shop_id uuid not null,
  customer_id uuid not null references customers,
  status text not null,
  total numeric(12, 2) not null,
  placed_at timestamptz not null default now()
);
create table products (
  sku text primary key,
  shop_id uuid not null,
  name text not null,
  price numeric(12, 2) not null
);
