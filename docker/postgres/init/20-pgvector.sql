-- pgvector needs a superuser to install. Runs on an empty data volume, and again from the
-- postgres-extensions service so that existing volumes get it too.
\connect agentflow_knowledge
CREATE EXTENSION IF NOT EXISTS vector;
\connect agentflow_knowledge_test
CREATE EXTENSION IF NOT EXISTS vector;
