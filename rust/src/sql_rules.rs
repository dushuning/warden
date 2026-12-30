//! Per-connection table and column restrictions for SQL connections.
//!
//! Guarantee: a statement the AI submits is refused before it reaches the database when it names
//! a denied table, or names a denied column while touching that column's table. `SELECT *` stays
//! usable; denied columns it carries come back masked. What this cannot see is anything already
//! stored in the database (views, routines, partitions under another name) and, on a writable
//! connection, data the AI copies elsewhere first: there the rules only assist.
//!
//! Names are matched as words in the statement text rather than through the syntax tree. The
//! parser and the server disagree in places (MySQL runs `1 --(SELECT …)` as arithmetic where the
//! parser sees a comment), and a rule that trusts the tree can be hidden from. Matching words
//! over-refuses now and then (an alias that happens to equal a denied table) and never under-refuses.
#[cfg(test)]
use crate::policy;
use crate::reasons;
use crate::{catalog, sql_syntax, text};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};
use std::ops::ControlFlow;
use std::sync::LazyLock;

pub const DENIED_TABLES: &str = "deniedTables";
pub const DENIED_COLUMNS: &str = "deniedColumns";
/// Where a token's own restrictions travel inside the connection as that token sees it. They sit
/// beside the connection's lists instead of being folded into them so that a refusal can say
/// which side asked for it; a person looking at the connection would otherwise not find the name.
/// Never stored on a connection: `with_token_rules` sets or clears them on every use.
const TOKEN_DENIED_TABLES: &str = "_tokenDeniedTables";
const TOKEN_DENIED_COLUMNS: &str = "_tokenDeniedColumns";
pub const MAX_DENIED_TABLES: usize = 200;
pub const MAX_COLUMN_RULE_TABLES: usize = 200;
pub const MAX_COLUMNS_PER_TABLE: usize = 100;
/// Longer than any identifier limit of the supported databases (PostgreSQL 63, MySQL 64).
const MAX_NAME_CHARS: usize = 128;
/// Characters a rule name may contain besides letters and digits. Anything else would need quoting
/// rules that differ per database, so such names are refused on save instead of never matching.
const NAME_PUNCTUATION: [char; 3] = ['_', '$', '-'];
/// Letters that MySQL's identifier collation compares equal to plain ASCII ones (`phöne` reads the
/// column `phone`): Latin-1 and Latin Extended, combining marks, fullwidth forms.
const FOLDABLE_RANGES: [std::ops::RangeInclusive<u32>; 4] = [
    0x00C0..=0x024F,
    0x0300..=0x036F,
    0x1E00..=0x1EFF,
    0xFF00..=0xFFEF,
];
/// Ways to run SQL held in a string, dump a table named by a string, or read column values out of
/// planner statistics and raw pages. None of them mentions the denied name as an identifier.
const BYPASS_WORDS: &[&str] = &[
    "query_to_xml",
    "query_to_xml_and_xmlschema",
    "query_to_xmlschema",
    "table_to_xml",
    "table_to_xml_and_xmlschema",
    "table_to_xmlschema",
    "schema_to_xml",
    "schema_to_xml_and_xmlschema",
    "database_to_xml",
    "database_to_xml_and_xmlschema",
    "cursor_to_xml",
    "dblink",
    "dblink_exec",
    "dblink_open",
    "dblink_send_query",
    "get_raw_page",
    "pg_stats",
    "pg_statistic",
    "pg_stats_ext",
    "pg_stats_ext_exprs",
    "pg_statistic_ext_data",
    "column_statistics",
    // MariaDB keeps per-column minimum, maximum and histogram values here.
    "column_stats",
    "sqlite_dbpage",
    // SQLite: `ANALYZE` stores sampled index keys, which are real column values.
    "sqlite_stat1",
    "sqlite_stat2",
    "sqlite_stat3",
    "sqlite_stat4",
    "dbstat",
    // PostgreSQL pageinspect, logical decoding and WAL inspection return stored tuples.
    "bt_page_items",
    "heap_page_items",
    "heap_page_item_attrs",
    "brin_page_items",
    "gist_page_items",
    "gist_page_items_bytea",
    "hash_page_items",
    "tuple_data_split",
    "pg_logical_slot_get_changes",
    "pg_logical_slot_peek_changes",
    "pg_logical_slot_get_binary_changes",
    "pg_logical_slot_peek_binary_changes",
    "pg_get_wal_block_info",
    "pg_get_wal_records_info",
    // ClickHouse reads a Join-engine table named by a string.
    "joinget",
    "joingetornull",
];
/// ClickHouse table functions that pick tables by a string or a pattern, on top of the ones that
/// already leave the database.
const TABLE_BY_NAME_FUNCTIONS: &[&str] = &[
    "merge",
    "dictionary",
    "mergetreeindex",
    "mergetreeprojection",
    "loop",
];
/// ClickHouse `COLUMNS('regex')` selects columns by pattern.
const COLUMNS_BY_PATTERN: &str = "columns";
const COUNT: &str = "count";
/// PostgreSQL `U&"ph!006Fne" UESCAPE '!'` spells an identifier with escapes the lexer cannot follow.
static UNICODE_ESCAPE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r#"(?i)\bu&\s*["']"#).unwrap());

struct TableRule {
    table: String,
    by_token: bool,
}
struct ColumnRule {
    table: String,
    columns: Vec<String>,
    by_token: bool,
}
/// Lower-cased view of what the connection stores, followed by what the token adds: every
/// supported database either folds unquoted identifiers or compares them without case, so one
/// case is the conservative choice. The two sides are only ever added together, which is what
/// makes a token unable to lift anything the connection denies.
struct Rules {
    tables: Vec<TableRule>,
    columns: Vec<ColumnRule>,
}
impl Rules {
    fn of(conn: &Value) -> Self {
        let lower = |v: &Value| v.as_str().map(str::to_lowercase);
        let tables = |field: &str, by_token: bool| {
            conn[field]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(lower)
                .map(move |table| TableRule { table, by_token })
        };
        let columns = |field: &str, by_token: bool| {
            conn[field]
                .as_array()
                .into_iter()
                .flatten()
                .map(move |entry| ColumnRule {
                    table: text(entry, "table").to_lowercase(),
                    columns: entry["columns"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(lower)
                        .collect(),
                    by_token,
                })
        };
        Rules {
            tables: tables(DENIED_TABLES, false)
                .chain(tables(TOKEN_DENIED_TABLES, true))
                .collect(),
            columns: columns(DENIED_COLUMNS, false)
                .chain(columns(TOKEN_DENIED_COLUMNS, true))
                .collect(),
        }
    }
    fn is_empty(&self) -> bool {
        self.tables.is_empty() && self.columns.is_empty()
    }
}
/// The connection as a token with its own restrictions sees it. `extra` is that token's entry for
/// this connection (already through `normalize`), or null.
pub fn with_token_rules(mut conn: Value, extra: &Value) -> Value {
    for (carried, stored) in [
        (TOKEN_DENIED_TABLES, DENIED_TABLES),
        (TOKEN_DENIED_COLUMNS, DENIED_COLUMNS),
    ] {
        match extra[stored].as_array().filter(|items| !items.is_empty()) {
            Some(items) => conn[carried] = json!(items),
            None => {
                if let Some(fields) = conn.as_object_mut() {
                    fields.remove(carried);
                }
            }
        }
    }
    conn
}
pub fn configured(conn: &Value) -> bool {
    !Rules::of(conn).is_empty()
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || NAME_PUNCTUATION.contains(&c))
}
/// Rules are matched by exact word at execution time, so a malformed name is rejected on save
/// instead of silently protecting nothing. Empty means off and is stored as null.
/// Table and column restrictions are matched against how each dialect can spell a name or
/// reach a row (see the per-dialect tests below). SQL Server's ways (bracketed names,
/// three- and four-part names, `FOR JSON`, catalog views) have not been through that review,
/// so the rules are not offered there rather than offered untested.
const UNREVIEWED_DIALECTS: &[&str] = &["sqlserver"];
pub fn normalize(next: &mut Value) -> Result<()> {
    let kind = text(next, "type");
    let sql = catalog::sql(kind) && !UNREVIEWED_DIALECTS.contains(&kind);
    let entries = |value: &Value| -> Result<Vec<Value>> {
        match value {
            Value::Null => Ok(vec![]),
            Value::Array(items) if sql || items.is_empty() => Ok(items.clone()),
            Value::Array(_) => bail!(reasons::rules_unsupported()),
            _ => bail!(reasons::rules_shape()),
        }
    };
    let name = |value: &Value| -> Result<String> {
        let name = value.as_str().unwrap_or_default().trim();
        ensure!(valid_name(name), reasons::rules_name_invalid(name));
        Ok(name.to_string())
    };
    let mut tables: Vec<String> = Vec::new();
    for value in entries(&next[DENIED_TABLES])? {
        let table = name(&value)?;
        if !tables.iter().any(|t| t.eq_ignore_ascii_case(&table)) {
            tables.push(table);
        }
    }
    ensure!(
        tables.len() <= MAX_DENIED_TABLES,
        reasons::rules_tables_limit(MAX_DENIED_TABLES)
    );
    next[DENIED_TABLES] = if tables.is_empty() {
        Value::Null
    } else {
        json!(tables)
    };
    let mut rules: Vec<Value> = Vec::new();
    for entry in entries(&next[DENIED_COLUMNS])? {
        let table = name(&entry["table"])?;
        ensure!(
            rules
                .iter()
                .all(|r| !text(r, "table").eq_ignore_ascii_case(&table)),
            reasons::rules_table_duplicate(&table)
        );
        let mut columns: Vec<String> = Vec::new();
        for value in entry["columns"].as_array().into_iter().flatten() {
            let column = name(value)?;
            if !columns.iter().any(|c| c.eq_ignore_ascii_case(&column)) {
                columns.push(column);
            }
        }
        ensure!(!columns.is_empty(), reasons::rules_table_no_columns(&table));
        ensure!(
            columns.len() <= MAX_COLUMNS_PER_TABLE,
            reasons::rules_columns_limit(&table, MAX_COLUMNS_PER_TABLE)
        );
        rules.push(json!({"table":table,"columns":columns}));
    }
    ensure!(
        rules.len() <= MAX_COLUMN_RULE_TABLES,
        reasons::rules_column_tables_limit(MAX_COLUMN_RULE_TABLES)
    );
    next[DENIED_COLUMNS] = if rules.is_empty() {
        Value::Null
    } else {
        json!(rules)
    };
    Ok(())
}
/// What the AI is told, so it does not spend calls discovering the boundary by being refused.
/// One list for both sides: to the AI it makes no difference who denied a name.
pub fn describe(conn: &Value) -> (Vec<String>, Vec<String>) {
    fn add(list: &mut Vec<String>, name: String) {
        if !list.iter().any(|known| known.eq_ignore_ascii_case(&name)) {
            list.push(name);
        }
    }
    let names = |v: &Value| -> Vec<String> {
        v.as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    };
    let (mut tables, mut columns) = (Vec::new(), Vec::new());
    for field in [DENIED_TABLES, TOKEN_DENIED_TABLES] {
        for table in names(&conn[field]) {
            add(&mut tables, table);
        }
    }
    for field in [DENIED_COLUMNS, TOKEN_DENIED_COLUMNS] {
        for entry in conn[field].as_array().into_iter().flatten() {
            let table = text(entry, "table");
            for column in names(&entry["columns"]) {
                add(&mut columns, format!("{table}.{column}"));
            }
        }
    }
    (tables, columns)
}
/// Every name the statement could be using as an identifier, lower-cased, plus the statement with
/// quotes and comments removed. Two readers are combined because each misses what the other sees:
/// the shared lexer follows MySQL's comment rules, the parser's tokenizer follows the dialect's.
fn words(kind: &str, command: &str) -> Result<(String, HashSet<String>)> {
    // SQLite reads a single-quoted name as an identifier where a string makes no sense.
    let quoted_names = kind == "sqlite";
    let mut found = HashSet::new();
    let code = sql_syntax::lex_sql(command, " ", &mut |quote, content| {
        if quote != '\'' || quoted_names {
            found.insert(content.trim().to_lowercase());
        }
    })?;
    found.extend(
        code.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
            .filter(|word| !word.is_empty())
            .map(str::to_lowercase),
    );
    let dialect = sql_syntax::sql_dialect(kind);
    for token in sqlparser::tokenizer::Tokenizer::new(dialect.as_ref(), command).tokenize()? {
        use sqlparser::tokenizer::Token;
        match token {
            Token::Word(word) => found.insert(word.value.trim().to_lowercase()),
            // A string in MySQL, an identifier once the server runs with ANSI_QUOTES.
            Token::DoubleQuotedString(name) => found.insert(name.trim().to_lowercase()),
            Token::SingleQuotedString(name) if quoted_names => {
                found.insert(name.trim().to_lowercase())
            }
            _ => false,
        };
    }
    Ok((code, found))
}
fn last_name(name: &sqlparser::ast::ObjectName) -> Option<String> {
    match name.0.last() {
        Some(sqlparser::ast::ObjectNamePart::Identifier(ident)) => Some(ident.value.to_lowercase()),
        _ => None,
    }
}
fn stop(reason: reasons::Reason) -> ControlFlow<anyhow::Error> {
    ControlFlow::Break(reason.into())
}
/// First pass: table functions that reach tables by string, and the names a restricted table goes
/// by inside this statement.
struct Sources<'a> {
    restricted: &'a HashSet<String>,
    aliases: HashSet<String>,
}
impl sqlparser::ast::Visitor for Sources<'_> {
    type Break = anyhow::Error;
    fn pre_visit_table_factor(
        &mut self,
        factor: &sqlparser::ast::TableFactor,
    ) -> ControlFlow<Self::Break> {
        use sqlparser::ast::TableFactor;
        match factor {
            TableFactor::Table {
                name,
                args: Some(_),
                ..
            }
            | TableFactor::Function { name, .. } => {
                if let Some(name) = last_name(name)
                    && (TABLE_BY_NAME_FUNCTIONS.contains(&name.as_str())
                        || sql_syntax::READONLY_DENIED_TABLE_FUNCTIONS.contains(&name.as_str()))
                {
                    return ControlFlow::Break(anyhow::anyhow!(reasons::rules_table_function(
                        &name
                    )));
                }
            }
            TableFactor::Table { name, alias, .. } => {
                if last_name(name).is_some_and(|name| self.restricted.contains(&name))
                    && let Some(alias) = alias
                {
                    // `FROM users AS u(a, b, c)` renames every column, the denied ones included.
                    if !alias.columns.is_empty() {
                        return stop(reasons::rules_column_alias());
                    }
                    self.aliases.insert(alias.name.value.to_lowercase());
                }
            }
            TableFactor::NestedJoin {
                alias: Some(alias), ..
            } if !self.restricted.is_empty() && !alias.columns.is_empty() => {
                return stop(reasons::rules_column_alias());
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }
}
/// Second pass, only for statements touching a table with denied columns. A wildcard is safe in
/// exactly one place: the outermost SELECT list of a plain query, where the result keeps the real
/// column names and the denied ones can be masked by name. Anywhere else the columns can be
/// renamed, packed into one value or copied before Warden sees them.
struct Shape<'a> {
    whole_rows: &'a HashSet<String>,
    top_query: Option<*const sqlparser::ast::Query>,
    top_select: Option<*const sqlparser::ast::Select>,
    wildcard_at_top: bool,
    sorted_by_position: bool,
}
fn positional(expr: &sqlparser::ast::Expr) -> bool {
    matches!(
        expr,
        sqlparser::ast::Expr::Value(value)
            if matches!(value.value, sqlparser::ast::Value::Number(..))
    )
}
fn holds_table_statement(set: &sqlparser::ast::SetExpr) -> bool {
    use sqlparser::ast::SetExpr;
    match set {
        SetExpr::Table(_) => true,
        SetExpr::SetOperation { left, right, .. } => {
            holds_table_statement(left) || holds_table_statement(right)
        }
        _ => false,
    }
}
impl sqlparser::ast::Visitor for Shape<'_> {
    type Break = anyhow::Error;
    fn pre_visit_query(&mut self, query: &sqlparser::ast::Query) -> ControlFlow<Self::Break> {
        use sqlparser::ast::{OrderByKind, SetExpr};
        let top = self.top_query.is_some_and(|top| std::ptr::eq(top, query));
        // `TABLE t` is `SELECT * FROM t`.
        if holds_table_statement(&query.body) {
            if !(top && matches!(*query.body, SetExpr::Table(_))) {
                return stop(reasons::rules_table_statement());
            }
            self.wildcard_at_top = true;
        }
        if top
            && let Some(order) = &query.order_by
            && let OrderByKind::Expressions(items) = &order.kind
            && items.iter().any(|item| positional(&item.expr))
        {
            self.sorted_by_position = true;
        }
        ControlFlow::Continue(())
    }
    fn pre_visit_select(&mut self, select: &sqlparser::ast::Select) -> ControlFlow<Self::Break> {
        use sqlparser::ast::{GroupByExpr, SelectItem, SelectItemQualifiedWildcardKind};
        let top = self.top_select.is_some_and(|top| std::ptr::eq(top, select));
        for item in &select.projection {
            let options = match item {
                SelectItem::Wildcard(options) => options,
                SelectItem::QualifiedWildcard(
                    SelectItemQualifiedWildcardKind::ObjectName(_),
                    options,
                ) => options,
                SelectItem::QualifiedWildcard(..) => {
                    return stop(reasons::rules_expr_wildcard());
                }
                _ => continue,
            };
            if !top {
                return stop(reasons::rules_wildcard_outer_only());
            }
            if options.opt_ilike.is_some()
                || options.opt_exclude.is_some()
                || options.opt_except.is_some()
                || options.opt_replace.is_some()
                || options.opt_rename.is_some()
                || options.opt_alias.is_some()
            {
                return stop(reasons::rules_wildcard_modifiers());
            }
            self.wildcard_at_top = true;
        }
        if top
            && let GroupByExpr::Expressions(items, _) = &select.group_by
            && items.iter().any(positional)
        {
            self.sorted_by_position = true;
        }
        ControlFlow::Continue(())
    }
    fn pre_visit_expr(&mut self, expr: &sqlparser::ast::Expr) -> ControlFlow<Self::Break> {
        use sqlparser::ast::{Expr, FunctionArg, FunctionArgExpr, FunctionArguments};
        match expr {
            Expr::Wildcard(_) | Expr::QualifiedWildcard(..) => {
                stop(reasons::rules_wildcard_in_expr())
            }
            // PostgreSQL and ClickHouse read a bare table name or alias as the whole row.
            Expr::Identifier(ident) if self.whole_rows.contains(&ident.value.to_lowercase()) => {
                ControlFlow::Break(anyhow::anyhow!(reasons::rules_whole_row(&ident.value)))
            }
            Expr::Function(function) => {
                let name = last_name(&function.name).unwrap_or_default();
                if name == COLUMNS_BY_PATTERN {
                    return stop(reasons::rules_column_pattern());
                }
                let FunctionArguments::List(list) = &function.args else {
                    return ControlFlow::Continue(());
                };
                for arg in &list.args {
                    let arg = match arg {
                        FunctionArg::Named { arg, .. }
                        | FunctionArg::ExprNamed { arg, .. }
                        | FunctionArg::Unnamed(arg) => arg,
                    };
                    let plain_count = matches!(arg, FunctionArgExpr::Wildcard) && name == COUNT;
                    if !plain_count && !matches!(arg, FunctionArgExpr::Expr(_)) {
                        return stop(reasons::rules_wildcard_function());
                    }
                }
                ControlFlow::Continue(())
            }
            _ => ControlFlow::Continue(()),
        }
    }
}
fn check_rules(rules: &Rules, kind: &str, command: &str) -> Result<()> {
    use sqlparser::ast::{Statement, Visit};
    ensure!(
        !UNICODE_ESCAPE.is_match(command),
        reasons::rules_unicode_escape()
    );
    let (code, words) =
        words(kind, command).map_err(|e| anyhow::anyhow!(reasons::rules_unrecognized(&e)))?;
    ensure!(
        !words.iter().any(|word| word.chars().any(|c| FOLDABLE_RANGES
            .iter()
            .any(|range| range.contains(&(c as u32))))),
        reasons::rules_confusable_name()
    );
    if let Some(rule) = rules.tables.iter().find(|rule| words.contains(&rule.table)) {
        bail!(if rule.by_token {
            reasons::rules_table_denied_by_token(&rule.table)
        } else {
            reasons::rules_table_denied(&rule.table)
        });
    }
    let restricted: Vec<&ColumnRule> = rules
        .columns
        .iter()
        .filter(|rule| words.contains(&rule.table))
        .collect();
    for rule in &restricted {
        if let Some(column) = rule.columns.iter().find(|column| words.contains(*column)) {
            bail!(if rule.by_token {
                reasons::rules_column_denied_by_token(&rule.table, column)
            } else {
                reasons::rules_column_denied(&rule.table, column)
            });
        }
    }
    if let Some(word) = BYPASS_WORDS.iter().find(|word| words.contains(**word)) {
        bail!(reasons::rules_word_denied(word));
    }
    // MySQL only ends a `--` comment after whitespace; the parser below always does.
    ensure!(
        !(["mysql", "mariadb"].contains(&kind) && code.contains("--")),
        reasons::rules_double_dash()
    );
    // The parser does not read `PRAGMA name(arg)`; a pragma returns structure, never rows.
    if kind == "sqlite" && sql_syntax::SQLITE_PRAGMA.is_match(command) {
        return Ok(());
    }
    let dialect = sql_syntax::sql_dialect(kind);
    let statements = sqlparser::parser::Parser::parse_sql(dialect.as_ref(), command)
        .map_err(|e| anyhow::anyhow!(reasons::rules_unparsed(&e)))?;
    ensure!(statements.len() == 1, reasons::multiple_statements());
    let mut statement = &statements[0];
    while let Statement::Explain {
        statement: inner, ..
    } = statement
    {
        statement = inner;
    }
    ensure!(
        !matches!(
            statement,
            Statement::Prepare { .. }
                | Statement::Execute { .. }
                | Statement::Deallocate { .. }
                | Statement::Call(_)
                | Statement::CreateFunction(_)
                | Statement::CreateProcedure { .. }
                | Statement::CreateTrigger(_)
        ),
        reasons::rules_procedures()
    );
    let restricted_tables: HashSet<String> =
        restricted.iter().map(|rule| rule.table.clone()).collect();
    let mut sources = Sources {
        restricted: &restricted_tables,
        aliases: restricted_tables.clone(),
    };
    if let ControlFlow::Break(e) = statement.visit(&mut sources) {
        return Err(e);
    }
    if restricted.is_empty() {
        return Ok(());
    }
    ensure!(
        matches!(
            statement,
            Statement::Query(_)
                | Statement::Insert(_)
                | Statement::Update(_)
                | Statement::Delete(_)
                | Statement::ExplainTable { .. }
                | Statement::ShowColumns { .. }
                | Statement::ShowCreate { .. }
                | Statement::ShowTables { .. }
                | Statement::ShowViews { .. }
                | Statement::ShowVariable { .. }
                | Statement::ShowVariables { .. }
                | Statement::ShowStatus { .. }
        ),
        reasons::rules_structure()
    );
    ensure!(!words.contains("natural"), reasons::rules_natural_join());
    let query = match statement {
        Statement::Query(query) => Some(&**query),
        _ => None,
    };
    ensure!(
        query.is_none() || !words.contains("into"),
        reasons::rules_into()
    );
    let mut shape = Shape {
        whole_rows: &sources.aliases,
        top_query: query.map(|query| query as *const _),
        top_select: query.and_then(|query| match &*query.body {
            sqlparser::ast::SetExpr::Select(select) => Some(&**select as *const _),
            _ => None,
        }),
        wildcard_at_top: false,
        sorted_by_position: false,
    };
    if let ControlFlow::Break(e) = statement.visit(&mut shape) {
        return Err(e);
    }
    ensure!(
        !(shape.wildcard_at_top && shape.sorted_by_position),
        reasons::rules_order_by_ordinal()
    );
    Ok(())
}
/// Runs before every SQL execution and dry run. Connections without rules are untouched.
pub fn check(conn: &Value, command: &str) -> Result<()> {
    let rules = Rules::of(conn);
    if rules.is_empty() {
        return Ok(());
    }
    check_rules(&rules, text(conn, "type"), command)
}
/// The only path a denied column's value has to the AI is a top-level wildcard, where the result
/// keeps the real column name. Masks by that name for every restricted table the statement names;
/// a join partner's column of the same name is masked too, which errs on the safe side.
pub fn mask_denied(conn: &Value, command: &str, value: &mut Value, masked: &mut BTreeSet<String>) {
    let rules = Rules::of(conn);
    if rules.columns.is_empty() {
        return;
    }
    // The statement passed `check` to get here, so it lexes; if it somehow does not, mask for
    // every rule rather than for none.
    let named = words(text(conn, "type"), command).ok();
    let denied: HashSet<&str> = rules
        .columns
        .iter()
        .filter(|rule| {
            named
                .as_ref()
                .is_none_or(|(_, words)| words.contains(&rule.table))
        })
        .flat_map(|rule| rule.columns.iter().map(String::as_str))
        .collect();
    if denied.is_empty() {
        return;
    }
    for row in value["rows"].as_array_mut().into_iter().flatten() {
        for (key, cell) in row.as_object_mut().into_iter().flatten() {
            // ClickHouse and SQLite can qualify result names (`u.phone`).
            let column = key.rsplit('.').next().unwrap_or(key).to_lowercase();
            if denied.contains(column.as_str()) && !cell.is_null() {
                *cell = json!(catalog::MASKED_VALUE);
                masked.insert(key.clone());
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn conn(kind: &str, readonly: bool) -> Value {
        json!({"type":kind,"readonly":readonly,
            "deniedTables":["secrets"],
            "deniedColumns":[{"table":"users","columns":["phone","id_card"]}]})
    }
    fn allowed(conn: &Value, sql: &str) {
        if let Err(e) = policy::check(conn, sql) {
            panic!("应放行却被拒绝：{sql}\n原因：{e}");
        }
    }
    fn denied(conn: &Value, sql: &str) {
        assert!(policy::check(conn, sql).is_err(), "应拒绝却放行：{sql}");
    }
    #[test]
    fn ordinary_queries_keep_working() {
        let c = conn("mysql", true);
        for sql in [
            "SELECT id, name FROM users",
            "SELECT * FROM users",
            "SELECT * FROM users WHERE name = 'phone'",
            "SELECT u.*, o.id FROM users u JOIN orders o ON o.user_id = u.id",
            "SELECT count(*) FROM users",
            "SELECT id FROM users ORDER BY 1",
            "SELECT * FROM users ORDER BY id LIMIT 10",
            "EXPLAIN SELECT * FROM users",
            "SHOW CREATE TABLE users",
            "DESCRIBE users",
            // Another table's column of the same name is not covered by the rule.
            "SELECT phone FROM orders",
            "SELECT * FROM (SELECT * FROM orders) o",
            // Names inside string literals are data, not references.
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'secrets'",
            "SELECT id FROM orders WHERE note = 'ask secrets team'",
        ] {
            allowed(&c, sql);
        }
    }
    #[test]
    fn denied_table_cannot_be_named_anywhere() {
        let c = conn("mysql", true);
        // MariaDB's engine-independent statistics hold real minimum and maximum values.
        denied(
            &c,
            "SELECT min_value, max_value FROM mysql.column_stats WHERE table_name = 'users'",
        );
        for sql in [
            "SELECT * FROM secrets",
            "SELECT 1 FROM `Secrets`",
            "SELECT 1 FROM app.secrets",
            "SELECT id FROM orders WHERE id IN (SELECT order_id FROM secrets)",
            "WITH s AS (SELECT id FROM secrets) SELECT * FROM s",
            "SELECT o.id FROM orders o JOIN secrets s ON s.id = o.id",
            "SHOW CREATE TABLE secrets",
            "DESCRIBE secrets",
            // MySQL with ANSI_QUOTES reads this as an identifier.
            "SELECT 1 FROM \"secrets\"",
        ] {
            denied(&c, sql);
        }
    }
    #[test]
    fn denied_column_cannot_be_named_with_its_table() {
        let c = conn("mysql", true);
        for sql in [
            "SELECT phone FROM users",
            "SELECT `PHONE` AS p FROM users",
            "SELECT concat(phone, '') FROM users",
            "SELECT u.phone FROM users u",
            "SELECT id FROM users WHERE phone LIKE '138%'",
            "SELECT id FROM users ORDER BY id_card",
            "SELECT id FROM users JOIN orders USING (phone)",
            "SELECT \"phone\" FROM users",
            "SELECT id FROM orders WHERE id = (SELECT max(phone) FROM users)",
            // Collation folding: MySQL resolves this to the column `phone`.
            "SELECT phöne FROM users",
        ] {
            denied(&c, sql);
        }
    }
    #[test]
    fn text_hidden_from_the_parser_is_still_read() {
        let c = conn("mysql", true);
        // MySQL runs `--(…)` as arithmetic; the parser takes the rest of the line as a comment.
        denied(
            &c,
            "SELECT o.id FROM orders o WHERE o.id = 1 --(SELECT phone FROM users LIMIT 1)",
        );
        denied(&c, "SELECT 1 /*!50000 UNION SELECT phone FROM users */");
        denied(&c, "SELECT 'a\\' , phone FROM users WHERE 'b' = 'b'");
        // A real comment is still a comment.
        allowed(&c, "SELECT id FROM users -- phone is off limits\n");
        allowed(&c, "SELECT id /* not secrets */ FROM orders");
    }
    #[test]
    fn wildcard_is_only_safe_in_the_outermost_select() {
        let c = conn("mysql", true);
        for sql in [
            "SELECT * FROM (SELECT * FROM users) t",
            "SELECT t.id FROM (SELECT * FROM users) t",
            "WITH c AS (SELECT * FROM users) SELECT * FROM c",
            "SELECT 1 AS a, 2 AS b UNION ALL SELECT * FROM users",
            "SELECT id FROM orders WHERE EXISTS (SELECT * FROM users)",
            "SELECT * FROM users ORDER BY 3",
            "SELECT * FROM users GROUP BY 3",
            "SELECT * FROM users NATURAL JOIN orders",
            "SELECT * FROM users INTO @a, @b",
            "SELECT json_arrayagg(u.*) FROM users u",
        ] {
            denied(&c, sql);
        }
    }
    #[test]
    fn postgres_whole_row_and_string_named_tables() {
        let c = conn("postgres", true);
        for sql in [
            "SELECT u FROM users u",
            "SELECT to_json(u) FROM users u",
            "SELECT row_to_json(users) FROM users",
            "SELECT u::text FROM users u",
            "SELECT * FROM users AS u(a, b, c)",
            "SELECT * FROM users u ORDER BY u",
            "SELECT U&\"ph!006Fne\" UESCAPE '!' FROM users",
            "SELECT most_common_vals FROM pg_stats WHERE tablename = 'users'",
            "SELECT table_to_xml('users', true, false, '')",
            "SELECT query_to_xml('select * from secrets', true, false, '')",
            "SELECT * FROM bt_page_items('secrets_pkey', 1)",
            "SELECT data FROM pg_logical_slot_peek_changes('s', NULL, NULL)",
            "TABLE secrets",
            "SELECT 1 UNION ALL TABLE users",
            // The parser does not read a bare TABLE statement, so it is refused like anything unreadable.
            "TABLE users",
        ] {
            denied(&c, sql);
        }
        allowed(&c, "SELECT u.* FROM users u");
        allowed(&c, "SELECT u.id, u.name FROM users u");
    }
    #[test]
    fn clickhouse_pattern_and_tuple_forms() {
        let c = conn("clickhouse", true);
        for sql in [
            "SELECT tuple(*) FROM users",
            "SELECT COLUMNS('ph') FROM users",
            "SELECT * EXCEPT (name) FROM users",
            "SELECT * FROM merge('app', '^sec')",
            "SELECT * FROM mergeTreeIndex('app', 'secrets')",
            "SELECT * FROM loop('app', 'secrets')",
            "SELECT joinGet('secrets', 'v', 1)",
        ] {
            denied(&c, sql);
        }
        allowed(&c, "SELECT * FROM users");
    }
    #[test]
    fn sqlite_pragmas_and_quoted_names() {
        let c = conn("sqlite", true);
        allowed(&c, "PRAGMA table_info(users)");
        // ANALYZE leaves sampled index keys, real column values, in the statistics tables.
        denied(&c, "SELECT tbl, idx, hex(sample) FROM sqlite_stat4");
        denied(&c, "SELECT * FROM sqlite_stat1");
        denied(&c, "SELECT * FROM dbstat");
        denied(&c, "PRAGMA table_info(secrets)");
        // SQLite falls back to an identifier when a single-quoted name cannot be a string.
        denied(&c, "SELECT u.'phone' FROM users u");
        denied(&c, "SELECT [phone] FROM users");
        allowed(&c, "SELECT * FROM users");
    }
    #[test]
    fn writable_connections_cannot_copy_or_reshape_restricted_tables() {
        let c = conn("mysql", false);
        for sql in [
            "INSERT INTO copy SELECT * FROM users",
            "CREATE TABLE copy AS SELECT * FROM users",
            "CREATE VIEW v AS SELECT id FROM users",
            "ALTER TABLE users RENAME TO people",
            "ALTER TABLE users CHANGE phone p VARCHAR(20)",
            "DROP TABLE secrets",
            "UPDATE orders o JOIN users u ON u.id = o.user_id SET o.note = u.phone",
            "PREPARE s FROM 'SELECT phone FROM users'",
            "CALL export_everything()",
            // Unreadable statements are refused rather than waved through.
            "HANDLER users OPEN",
        ] {
            denied(&c, sql);
        }
        for sql in [
            "UPDATE users SET name = 'x' WHERE id = 1",
            "DELETE FROM users WHERE id = 1",
            "INSERT INTO users (id, name) VALUES (1, 'x')",
            "CREATE TABLE notes (id INT)",
            "INSERT INTO orders (id, note) VALUES (1, 'a/b')",
        ] {
            allowed(&c, sql);
        }
    }
    #[test]
    fn connections_without_rules_are_untouched() {
        let c = json!({"type":"mysql","readonly":false});
        allowed(&c, "CALL anything()");
        allowed(&c, "SELECT 'a\\'b' FROM secrets");
        allowed(&c, "HANDLER users OPEN");
        assert!(!configured(&c));
    }
    #[test]
    fn masks_denied_columns_brought_in_by_a_wildcard() {
        let c = conn("mysql", true);
        let mut value = json!({"rows":[
            {"id":1,"name":"a","Phone":"13800000000","id_card":null},
            {"id":2,"name":"b","u.phone":"13900000000","id_card":"110"}]});
        let mut masked = BTreeSet::new();
        mask_denied(&c, "SELECT * FROM users u", &mut value, &mut masked);
        assert_eq!(value["rows"][0]["Phone"], catalog::MASKED_VALUE);
        assert_eq!(value["rows"][0]["name"], "a");
        assert!(value["rows"][0]["id_card"].is_null());
        assert_eq!(value["rows"][1]["u.phone"], catalog::MASKED_VALUE);
        assert_eq!(value["rows"][1]["id_card"], catalog::MASKED_VALUE);
        assert_eq!(masked.len(), 3);
        // The rule belongs to `users`; a query that never names it keeps its own `phone`.
        let mut other = json!({"rows":[{"phone":"021-1"}]});
        mask_denied(&c, "SELECT * FROM shops", &mut other, &mut BTreeSet::new());
        assert_eq!(other["rows"][0]["phone"], "021-1");
    }
    #[test]
    fn rules_are_validated_and_normalized_on_save() {
        let mut next = json!({"type":"mysql",
            "deniedTables":[" secrets ","SECRETS","audit_log"],
            "deniedColumns":[{"table":"users","columns":["phone","Phone"," id_card "]}]});
        normalize(&mut next).unwrap();
        assert_eq!(next[DENIED_TABLES], json!(["secrets", "audit_log"]));
        assert_eq!(
            next[DENIED_COLUMNS],
            json!([{"table":"users","columns":["phone","id_card"]}])
        );
        assert_eq!(
            describe(&next),
            (
                vec!["secrets".to_string(), "audit_log".to_string()],
                vec!["users.phone".to_string(), "users.id_card".to_string()]
            )
        );
        let mut empty = json!({"type":"mysql","deniedTables":[],"deniedColumns":[]});
        normalize(&mut empty).unwrap();
        assert!(empty[DENIED_TABLES].is_null() && empty[DENIED_COLUMNS].is_null());
        for bad in [
            json!({"type":"mysql","deniedTables":["app.secrets"]}),
            json!({"type":"mysql","deniedTables":["my table"]}),
            json!({"type":"mysql","deniedTables":["`x`"]}),
            json!({"type":"mysql","deniedTables":"secrets"}),
            json!({"type":"mysql","deniedColumns":[{"table":"users","columns":[]}]}),
            json!({"type":"mysql","deniedColumns":[{"table":"users","columns":["a"]},{"table":"Users","columns":["b"]}]}),
            json!({"type":"redis","deniedTables":["secrets"]}),
            json!({"type":"ssh","deniedColumns":[{"table":"users","columns":["a"]}]}),
        ] {
            let mut bad = bad;
            assert!(normalize(&mut bad).is_err(), "应拒绝保存：{bad}");
        }
        let mut other = json!({"type":"redis","deniedTables":[]});
        normalize(&mut other).unwrap();
    }
}
