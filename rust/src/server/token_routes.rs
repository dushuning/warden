//! Called only after the shared session and vault checks in admin().
use super::*;

pub(super) fn dispatch(
    mut s: std::sync::MutexGuard<'_, State>,
    method: &str,
    parts: &[&str],
    body: Value,
    shared: &Shared,
    session_header: &str,
) -> Result<Value> {
    match (method, parts) {
        ("GET", ["tokens"]) => Ok(json!(
            s.vault.data["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .cloned()
                .map(public_token)
                .collect::<Vec<_>>()
        )),
        ("POST", ["tokens"]) => {
            ensure!(
                !text(&body, "name").trim().is_empty(),
                reasons::token_name_required()
            );
            // 有效期：不传为永久；界面提供 30 / 90 天。
            let expires_at = expires_at(&body)?;
            let token = format!("wd_{}", crate::random_token());
            let item = json!({"id":uuid::Uuid::new_v4().to_string(),"name":body["name"],"prefix":&token[..7],"hash":crate::hash_token(&token),"secret":token,"createdAt":now(),"expiresAt":expires_at,"revoked":false,"connections":normalize_scope(&body,&s)?,"connectionModes":normalize_modes(&body,&s)?,TOKEN_RULES_FIELD:normalize_rules(&body,&s)?});
            let mut data = s.vault.data.clone();
            data["tokens"].as_array_mut().unwrap().push(item.clone());
            s.vault.commit(data)?;
            let mut output = public_token(item);
            let audit = s.audit.clone();
            drop(s);
            admin_record(
                &audit,
                "token_issued",
                &Value::Null,
                match scope_size(&output) {
                    Some(count) => reasons::event_token_issued_some(text(&output, "name"), count),
                    None => reasons::event_token_issued_all(text(&output, "name")),
                },
            );
            output["token"] = json!(token);
            crate::log("token_issued", text(&output, "id"));
            Ok(output)
        }
        // Reusable secrets stay inside the encrypted vault; ordinary listing never returns them.
        ("POST", ["tokens", id, "reveal"]) => {
            master(&mut s, text(&body, "password"), false)?;
            let item = s.vault.data["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked());
            ensure!(!expired(&item), reasons::token_expired_issue_new());
            ensure!(
                !text(&item, "secret").is_empty(),
                reasons::token_secret_not_stored()
            );
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"reveal_token","status":"ok"}), &reasons::event_token_setup_viewed()))?;
            let s = shared.lock().unwrap();
            ensure!(
                s.vault.unlocked() && s.auth_epoch == epoch && s.sessions.contains(session_header),
                reasons::session_gone_no_secret()
            );
            ensure!(
                s.vault.data["tokens"]
                    .as_array()
                    .is_some_and(|tokens| tokens
                        .iter()
                        .any(|current| current == &item && usable(current))),
                reasons::token_changed_no_secret()
            );

            crate::log("token_revealed", id);
            Ok(json!({"token":item["secret"]}))
        }
        // 续期：令牌原文不变，AI 工具里的配置无需改动；已过期的也能恢复，已吊销的不行。
        ("POST", ["tokens", id, "expiry"]) => {
            let expires = expires_at(&body)?;
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked_no_renew());
            item["expiresAt"] = expires.clone();
            let name = text(item, "name").to_string();
            s.vault.commit(data)?;
            let what = match expires.as_str() {
                Some(date) => reasons::event_token_renewed_until(&name, &date[..DATE_CHARS]),
                None => reasons::event_token_renewed_forever(&name),
            };
            let audit = s.audit.clone();
            drop(s);
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"renew_token","status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log("token_renewed", id);
            Ok(json!({"ok":true,"expiresAt":expires}))
        }
        // Unlike revoking, switching a token off can be undone and keeps its scope and secret.
        ("POST", ["tokens", id, "enabled"]) => {
            ensure!(body["enabled"].is_boolean(), reasons::enabled_shape());
            let enabled = body["enabled"] == true;
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked_no_toggle());
            if enabled {
                item.as_object_mut().unwrap().remove("disabled");
            } else {
                item["disabled"] = json!(true);
            }
            let saved = item.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            let name = text(&saved, "name");
            let what = if enabled {
                reasons::event_token_enabled(name)
            } else {
                reasons::event_token_disabled(name)
            };
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":if enabled {"token_enabled"} else {"token_disabled"},"status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log(
                if enabled {
                    "token_enabled"
                } else {
                    "token_disabled"
                },
                id,
            );
            Ok(public_token(saved))
        }
        // The name is only a label: grants and audit attribution go by the token id.
        ("POST", ["tokens", id, "name"]) => {
            let name = text(&body, "name").trim().to_string();
            ensure!(!name.is_empty(), reasons::token_name_required());
            ensure!(
                name.chars().count() <= TOKEN_NAME_MAX_CHARS,
                reasons::token_name_too_long(TOKEN_NAME_MAX_CHARS)
            );
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            let previous = text(item, "name").to_string();
            item["name"] = json!(name);
            let saved = item.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            if previous != name
                && let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"token_renamed","status":"ok"}), &reasons::event_token_renamed(&previous, &name)))
            {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log("token_renamed", id);
            Ok(public_token(saved))
        }
        ("POST", ["tokens", id, action]) if *action == "scope" || *action == "revoke" => {
            let modes = if *action == "scope" {
                normalize_modes(&body, &s)?
            } else {
                Value::Null
            };
            let scope = if *action == "scope" {
                normalize_scope(&body, &s)?
            } else {
                Value::Null
            };
            let rules = if *action == "scope" {
                normalize_rules(&body, &s)?
            } else {
                Value::Null
            };
            // Lifting a restriction widens what the AI can read, so it gets its own audit line
            // instead of hiding inside "scope changed"; tokens saved before this field count as empty.
            let mut rules_changed = false;
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            if *action == "scope" {
                item["connections"] = scope;
                item["connectionModes"] = modes;
                rules_changed = item[TOKEN_RULES_FIELD]
                    .as_object()
                    .cloned()
                    .unwrap_or_default()
                    != rules.as_object().cloned().unwrap_or_default();
                item[TOKEN_RULES_FIELD] = rules;
            } else {
                item["revoked"] = json!(true);
            }
            let rules_event = rules_changed.then(|| match token_rules_size(item) {
                0 => reasons::event_token_rules_none(text(item, "name")),
                count => reasons::event_token_rules_some(text(item, "name"), count),
            });
            let name = text(item, "name");
            let what = if *action != "scope" {
                reasons::event_token_revoked(name)
            } else {
                match scope_size(item) {
                    Some(count) => reasons::event_token_scope_some(name, count),
                    None => reasons::event_token_scope_all(name),
                }
            };
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            admin_record(
                &audit,
                if *action == "scope" {
                    "token_scope_changed"
                } else {
                    "token_revoked"
                },
                &Value::Null,
                what,
            );
            if let Some(what) = rules_event {
                admin_record(&audit, "token_rules_changed", &Value::Null, what);
            }
            crate::log(
                if *action == "scope" {
                    "token_scope_changed"
                } else {
                    "token_revoked"
                },
                id,
            );
            Ok(json!({"ok":true}))
        }
        _ => error(404, reasons::endpoint_missing()),
    }
}
