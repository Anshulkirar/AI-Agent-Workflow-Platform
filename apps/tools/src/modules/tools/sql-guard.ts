// Decides whether a user's or model's SQL may run. Uses PostgreSQL's own parser, and refuses
// everything it does not recognise: statement kinds, syntax nodes, functions and schemas.
import { parse } from "libpg-query";

export class SqlRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlRejectedError";
  }
}

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** The only syntax nodes a query may contain. Every write and utility statement is absent. */
const NODES = words(`
  SelectStmt ResTarget ColumnRef A_Star A_Const A_Expr A_ArrayExpr A_Indirection A_Indices BoolExpr
  NullTest BooleanTest CaseExpr CaseWhen CoalesceExpr MinMaxExpr RowExpr SubLink FuncCall NamedArgExpr
  TypeCast CollateClause ParamRef SQLValueFunction List String Integer Float Boolean BitString
  RangeVar RangeSubselect RangeFunction JoinExpr SortBy WindowDef GroupingSet GroupingFunc CommonTableExpr
`);

/**
 * Functions with no side effects that read nothing but their arguments. Others are refused, because
 * many reach files, other tables, other servers or session settings (pg_read_file, query_to_xml,
 * dblink, set_config, pg_terminate_backend, lo_export ...).
 */
const FUNCTIONS = words(`
  count sum avg min max array_agg string_agg json_agg jsonb_agg json_object_agg jsonb_object_agg bool_and
  bool_or every stddev stddev_pop stddev_samp variance var_pop var_samp percentile_cont percentile_disc
  mode corr row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value
  abs ceil ceiling floor round trunc mod power sqrt exp ln log sign div greatest least width_bucket random
  lower upper length char_length octet_length substr substring trim btrim ltrim rtrim lpad rpad left right
  replace translate split_part strpos position overlay concat concat_ws format initcap reverse repeat
  starts_with regexp_replace regexp_match regexp_matches regexp_split_to_array regexp_split_to_table
  like_escape similar_to_escape md5 to_char to_date to_number to_timestamp
  now date_trunc date_part extract age make_date make_timestamp make_interval timezone overlaps
  clock_timestamp statement_timestamp transaction_timestamp
  array_length array_position array_remove array_to_string string_to_array cardinality unnest generate_series
  to_json to_jsonb row_to_json array_to_json json_build_object jsonb_build_object json_build_array
  jsonb_build_array json_array_length jsonb_array_length json_array_elements jsonb_array_elements
  json_array_elements_text jsonb_array_elements_text json_extract_path jsonb_extract_path
  json_extract_path_text jsonb_extract_path_text json_each jsonb_each json_each_text jsonb_each_text
  json_object_keys jsonb_object_keys jsonb_typeof json_typeof jsonb_pretty
`);

const isSystemSchema = (schema: string) => schema === "information_schema" || schema.startsWith("pg_");

/** The explicit schema allow-list of a tool: "public" unless configured. System schemas never count. */
export function allowedSchemas(value: unknown) {
  const listed = Array.isArray(value) ? value.map(String) : String(value ?? "").split(",");
  const schemas = listed.map((schema) => schema.trim()).filter(Boolean);
  if (!schemas.length) return ["public"];
  const system = schemas.find(isSystemSchema);
  if (system) throw new SqlRejectedError(`Schema "${system}" cannot be allowed.`);
  return schemas;
}

type Node = Record<string, unknown>;

const names = (list: unknown) => (list as Array<{ String?: { sval?: string } }>).map((item) => item.String?.sval ?? "");

/** `name` or `pg_catalog.name`: refuses anything picked out of another schema. */
function builtinName(list: unknown, what: string) {
  const parts = names(list);
  if (parts.length > 2 || (parts.length === 2 && parts[0] !== "pg_catalog")) {
    throw new SqlRejectedError(`${what} "${parts.join(".")}" is not allowed.`);
  }
  return parts.at(-1)!;
}

function checkTable(table: Node, schemas: Set<string>) {
  const { catalogname, schemaname, relname } = table as { catalogname?: string; schemaname?: string; relname: string };
  if (catalogname) throw new SqlRejectedError("References to another database are not allowed.");
  if (schemaname) {
    if (!schemas.has(schemaname)) throw new SqlRejectedError(`Access to schema "${schemaname}" is not allowed.`);
  } else if (relname.startsWith("pg_")) {
    // PostgreSQL searches pg_catalog for unqualified names whatever search_path says.
    throw new SqlRejectedError("System catalogs are not allowed.");
  }
}

function walk(value: unknown, schemas: Set<string>) {
  if (Array.isArray(value)) return value.forEach((item) => walk(item, schemas));
  if (!value || typeof value !== "object") return;

  for (const [key, child] of Object.entries(value as Node)) {
    // Node types are capitalised; field names are not.
    if (/^[A-Z]/.test(key)) {
      if (!NODES.has(key)) throw new SqlRejectedError("Only read-only SELECT queries are allowed.");
      const node = child as Node;
      if (key === "RangeVar") checkTable(node, schemas);
      if (key === "FuncCall") {
        const name = builtinName(node.funcname, "Function");
        if (!FUNCTIONS.has(name)) throw new SqlRejectedError(`Function "${name}" is not allowed.`);
      }
    } else if (key === "intoClause" || key === "lockingClause") {
      throw new SqlRejectedError("SELECT INTO and row locks are not allowed.");
    } else if (key === "typeName") {
      // reg* types look objects up in the system catalogs.
      const type = builtinName((child as Node).names, "Type");
      if (type.startsWith("reg") || type.startsWith("pg_")) throw new SqlRejectedError(`Type "${type}" is not allowed.`);
    } else if ((key === "operName" || key === "useOp" || (key === "name" && Array.isArray(child))) && child) {
      builtinName(child, "Operator");
    }
    walk(child, schemas);
  }
}

/** Throws unless `sql` is exactly one read-only SELECT over the allowed schemas. */
export async function assertReadOnlyQuery(sql: string, schemas: string[]) {
  if (sql.length > 20_000) throw new SqlRejectedError("The query is too long.");
  let statements: Array<{ stmt: Node }>;
  try {
    statements = ((await parse(sql)) as { stmts?: Array<{ stmt: Node }> }).stmts ?? [];
  } catch (error) {
    throw new SqlRejectedError(`Invalid SQL: ${(error as Error).message}`);
  }
  if (statements.length !== 1) throw new SqlRejectedError("Exactly one statement is allowed.");
  if (!statements[0]!.stmt.SelectStmt) throw new SqlRejectedError("Only read-only SELECT queries are allowed.");
  walk(statements[0]!.stmt, new Set(schemas));
}
