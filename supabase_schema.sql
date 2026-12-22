-- Optional Supabase (PostgreSQL) schema for the AI Assistant Chatbot.
-- Run this in your Supabase SQL Editor if you want cloud persistence instead of local SQLite.

create table if not exists public.chats (
  id uuid primary key,
  user_id text not null default '',
  title text not null,
  created_at bigint not null,
  updated_at bigint not null
);

create index if not exists idx_chats_user_updated
  on public.chats(user_id, updated_at);

create table if not exists public.messages (
  id uuid primary key,
  chat_id uuid not null references public.chats(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  attachments_json jsonb not null default '[]'::jsonb,
  sources_json jsonb not null default '[]'::jsonb,
  created_at bigint not null
);

create index if not exists idx_messages_chat_created
  on public.messages(chat_id, created_at);

create table if not exists public.pdf_documents (
  id uuid primary key,
  chat_id uuid not null references public.chats(id) on delete cascade,
  name text not null,
  page_count integer not null,
  chunk_count integer not null,
  created_at bigint not null
);

create table if not exists public.pdf_chunks (
  id uuid primary key,
  document_id uuid not null references public.pdf_documents(id) on delete cascade,
  chat_id uuid not null references public.chats(id) on delete cascade,
  page_number integer not null,
  chunk_index integer not null,
  content text not null
);

create index if not exists idx_pdf_chunks_chat
  on public.pdf_chunks(chat_id, page_number);
