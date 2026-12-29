//! Called only after the shared session and vault checks in admin().
use super::*;

pub(super) fn dispatch(
    s: std::sync::MutexGuard<'_, State>,
    method: &str,
    parts: &[&str],
    body: Value,
    query: &HashMap<String, String>,
) -> Result<Value> {
    match (method, parts) {
        // The App has no file API; the gateway writes to a path the user picked in a system save panel.
        ("POST", ["audit", "export"]) => {
            let path = PathBuf::from(text(&body, "path"));
            ensure!(path.is_absolute(), reasons::export_path_relative());
            ensure!(
                path.extension().is_some_and(
                    |e| e.eq_ignore_ascii_case("csv") || e.eq_ignore_ascii_case("json")
                ),
                reasons::export_format()
            );
            let filters: HashMap<String, String> = body
                .as_object()
                .map(|o| {
                    o.iter()
                        .filter(|(k, _)| k.as_str() != "path")
                        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            let audit = s.audit.clone();
            drop(s);
            let count = audit.export(&filters, &path)?;
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"export_audit","status":"ok"}), &reasons::event_audit_exported(count, &path.display())))?;
            Ok(json!({"count":count,"path":path.display().to_string()}))
        }
        ("GET", ["audit-review"]) => {
            let audit = s.audit.clone();
            drop(s);
            audit.work_review(query)
        }
        ("GET", ["audit-task"]) => {
            let token_id = query.get("tokenId").map(String::as_str).unwrap_or("");
            let task_id = query.get("taskId").map(String::as_str).unwrap_or("");
            ensure!(
                !token_id.is_empty() && !task_id.is_empty(),
                reasons::task_ids_required()
            );
            let audit = s.audit.clone();
            drop(s);
            audit.task_summary(token_id, task_id)
        }
        ("GET", ["audit-changes"]) => {
            let number = |key: &str, fallback: i64| -> Result<i64> {
                Ok(query
                    .get(key)
                    .map(|value| value.parse::<i64>())
                    .transpose()?
                    .unwrap_or(fallback))
            };
            let after = number("after", 0)?;
            let limit = number("limit", 100)?;
            ensure!(after >= 0 && limit >= 1, reasons::changes_cursor_invalid());
            let actor = query
                .get("actor")
                .map(String::as_str)
                .unwrap_or("all")
                .to_string();
            let audit = s.audit.clone();
            drop(s);
            audit.changes(after, limit as usize, &actor)
        }
        ("GET", ["audit-denials"]) => {
            let after = query
                .get("after")
                .map(|value| value.parse::<i64>())
                .transpose()?
                .unwrap_or(0);
            ensure!(after >= 0, reasons::read_position_invalid());
            let audit = s.audit.clone();
            drop(s);
            audit.denied_summary(after)
        }
        ("GET", ["audit"]) => {
            // Searches may scan the whole table; never hold the state lock while they run.
            let audit = s.audit.clone();
            drop(s);
            audit.query(query)
        }
        _ => error(404, reasons::endpoint_missing()),
    }
}
