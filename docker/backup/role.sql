-- Creates the read-only backup role. Safe to run again; also updates its password.
\getenv backup_password BACKUP_DB_PASSWORD
SELECT 'CREATE ROLE agentflow_backup LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentflow_backup') \gexec
ALTER ROLE agentflow_backup PASSWORD :'backup_password' CONNECTION LIMIT 2;
GRANT pg_read_all_data TO agentflow_backup;
GRANT CONNECT ON DATABASE agentflow_auth, agentflow_workflow, agentflow_agent,
  agentflow_execution, agentflow_tools, agentflow_knowledge TO agentflow_backup;
