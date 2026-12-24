/**
 * The tool catalogue. `key` is the stored definition key (what picks an executor), `id` the
 * catalogue slug the UI uses. Entries without an executor can be configured but not run yet.
 */
export type CatalogField = {
  key: string;
  label: string;
  type: "text" | "textarea" | "password" | "number" | "select" | "switch";
  /** Stored encrypted and never returned. Everything else is plain configuration. */
  secret?: boolean;
  required?: boolean;
  options?: string[];
  defaultValue?: string | number | boolean;
  placeholder?: string;
  hint?: string;
};

export type ToolDefinition = {
  key: string;
  id: string;
  name: string;
  description: string;
  category: string;
  executable: boolean;
  fields: CatalogField[];
  credentialFields: { name: string; label: string; secret: true }[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
};

const secret = (key: string, label: string, required = true, placeholder?: string): CatalogField => ({
  key, label, type: "password", secret: true, required, ...(placeholder && { placeholder }),
});
const text = (key: string, label: string, required = false, placeholder?: string): CatalogField => ({
  key, label, type: "text", required, ...(placeholder && { placeholder }),
});
const select = (key: string, label: string, options: string[]): CatalogField => ({
  key, label, type: "select", options, defaultValue: options[0],
});

const headers: CatalogField = {
  key: "headers", label: "Headers (JSON)", type: "textarea", secret: true,
  placeholder: '{ "Accept": "application/json" }', hint: "Encrypted: headers often carry tokens.",
};
const httpFields: CatalogField[] = [
  text("url", "URL", true, "https://api.example.com/v1/items"),
  select("method", "Method", ["GET", "POST", "PUT", "PATCH", "DELETE"]),
  secret("apiKey", "API key (sent as a Bearer token)", false),
  headers,
  { key: "timeoutMs", label: "Timeout (ms)", type: "number", defaultValue: 10000 },
];

const object = { type: "object" };
const queryInput = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };

function define(
  id: string,
  name: string,
  category: string,
  description: string,
  fields: CatalogField[] = [],
  executor?: { key: string; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> },
): ToolDefinition {
  return {
    key: executor?.key ?? id,
    id,
    name,
    description,
    category,
    executable: Boolean(executor),
    fields,
    credentialFields: fields.filter((field) => field.secret).map((field) => ({ name: field.key, label: field.label, secret: true as const })),
    inputSchema: executor?.inputSchema ?? object,
    outputSchema: executor?.outputSchema ?? object,
  };
}

export const toolDefinitions: ToolDefinition[] = [
  define("web-search", "Web Search", "Search", "Search the web for up-to-date information.", [
    select("provider", "Search provider", ["Brave Search", "Bing", "Google Programmable Search", "Tavily"]),
    secret("apiKey", "API key"),
    text("cx", "Search engine ID", false, "Google Programmable Search only"),
  ], { key: "web_search", inputSchema: queryInput, outputSchema: { type: "object", properties: { results: { type: "array" } } } }),
  define("web-scraping", "Web Scraping", "Search", "Extract content and links from web pages.", [text("userAgent", "User agent")]),
  define("api-request", "API Request", "Integrations", "Call any REST endpoint with custom headers.", httpFields,
    { key: "http", inputSchema: { type: "object", properties: { url: { type: "string" }, method: { type: "string" }, body: {} } } }),
  define("database-query", "Database Query", "Data", "Run read-only SQL against a PostgreSQL database.", [
    secret("connectionString", "Connection string", true, "postgres://user:password@host:5432/database"),
    { key: "query", label: "Fixed SQL query", type: "textarea", hint: "Optional. Agents can then only run this query. Use $1, $2 for values." },
    text("allowedSchemas", "Allowed schemas", false, "public"),
    { key: "timeoutMs", label: "Query timeout (ms, at most 30000)", type: "number", defaultValue: 10000 },
  ], { key: "postgres", inputSchema: { type: "object", properties: { query: { type: "string" }, params: { type: "array" } } } }),
  define("code-execution", "Code Execution", "Code", "Run Python or JavaScript in a secure sandbox."),
  define("file-processing", "File Processing", "Data", "Parse PDFs, docs and spreadsheets."),
  define("send-email", "Send Email", "Communication", "Draft and send emails on your behalf.", [
    text("host", "SMTP host", true, "smtp.example.com"),
    { key: "port", label: "SMTP port", type: "number", required: true, defaultValue: 587 },
    text("from", "From address", true),
    text("username", "Username", true),
    secret("password", "Password"),
  ]),
  define("slack", "Slack Message", "Communication", "Post updates to Slack channels.", [
    secret("botToken", "Bot token", true, "xoxb-…"),
    text("defaultChannel", "Default channel", false, "#general"),
  ]),
  define("github", "GitHub", "Integrations", "Read repositories, issues and pull requests.", [
    secret("token", "Personal access token", true, "ghp_…"),
    text("org", "Organization"),
  ]),
  define("notion", "Notion", "Integrations", "Search and update Notion pages.", [secret("token", "Integration token")]),
  define("calculator", "Calculator", "Code", "Evaluate precise math expressions."),
  define("google-drive", "Google Drive", "Integrations", "Search and read files in shared drives.", [
    text("account", "Google account", true),
    secret("token", "OAuth refresh token"),
  ]),
  define("jira", "Jira", "Integrations", "Create, search and update issues.", [
    text("site", "Site URL", true, "https://acme.atlassian.net"),
    text("email", "Account email", true),
    secret("token", "API token"),
  ]),
  define("stripe", "Stripe", "Data", "Look up customers, invoices and subscriptions.", [secret("secretKey", "Restricted API key", true, "rk_live_…")]),
  define("wikipedia", "Wikipedia", "Search", "Look up encyclopedic facts and summaries."),
  define("translate", "Translate", "AI", "Translate text between 100+ languages.", [
    select("provider", "Provider", ["DeepL", "Google Translate"]),
    secret("apiKey", "API key"),
  ]),
  define("image-generation", "Image Generation", "AI", "Create images from text prompts.", [secret("apiKey", "API key")]),
  define("calendar", "Calendar", "Communication", "Check availability and schedule meetings.", [
    select("provider", "Calendar provider", ["Google Calendar", "Outlook"]),
    text("account", "Account email", true),
    secret("token", "OAuth refresh token"),
  ]),
  define("custom-tool", "Custom Tool", "Custom", "Call your own HTTP API with a JSON input schema.", httpFields, { key: "custom" }),
];

export const definitionByKey = new Map(toolDefinitions.map((definition) => [definition.key, definition]));
export const executableKeys = toolDefinitions.filter((definition) => definition.executable).map((definition) => definition.key);

/**
 * Moves secret fields out of configuration, which is stored in plain text, whatever the caller put
 * where. A blank or null secret is dropped from `remove` as well, so it clears a stored value.
 */
export function splitSecrets(definitionKey: string, config: Record<string, unknown>, credentials: Record<string, unknown> = {}) {
  const secretKeys = new Set(definitionByKey.get(definitionKey)?.fields.filter((field) => field.secret).map((field) => field.key));
  const plain: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) (secretKeys.has(key) ? secrets : plain)[key] = value;
  Object.assign(secrets, credentials);
  const remove = Object.keys(secrets).filter((key) => secrets[key] === "" || secrets[key] === null);
  for (const key of remove) delete secrets[key];
  return { config: plain, secrets, remove };
}
