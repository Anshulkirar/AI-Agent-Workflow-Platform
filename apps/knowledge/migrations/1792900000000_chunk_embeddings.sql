-- Up Migration
-- A superuser must have created the extension already (docker/postgres/init/20-pgvector.sql);
-- this is then a no-op that any role may run.
CREATE EXTENSION IF NOT EXISTS vector;

-- The old column held 64-bucket word counts, which mean nothing to the new search. Existing chunks
-- keep their text; the worker embeds those without a vector.
ALTER TABLE knowledge_chunks DROP COLUMN embedding;
ALTER TABLE knowledge_chunks ADD COLUMN embedding vector(1536), ADD COLUMN embedding_model text;

-- Cosine distance (<=>): compares direction, so a chunk's length doesn't matter.
CREATE INDEX knowledge_chunks_embedding_idx ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);

-- Down Migration
DROP INDEX knowledge_chunks_embedding_idx;
ALTER TABLE knowledge_chunks DROP COLUMN embedding, DROP COLUMN embedding_model;
ALTER TABLE knowledge_chunks ADD COLUMN embedding jsonb NOT NULL DEFAULT '[]'::jsonb;
