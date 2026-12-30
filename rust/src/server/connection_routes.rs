//! Called only after the shared session and vault checks in admin().
use super::*;

pub(super) fn dispatch(
    mut s: std::sync::MutexGuard<'_, State>,
    method: &str,
    parts: &[&str],
    mut body: Value,
    shared: &Shared,
    session_header: &str,
) -> Result<Value> {
    match (method, parts) {
        ("POST", ["connections", id, "permissions"]) => {
            let current = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            if body["expected"] != permission_snapshot(&current) {
                return coded(409, "permission_changed", reasons::permission_changed());
            }
            let mut patch = public(current.clone());
            ensure!(body["readonly"].is_boolean(), reasons::readonly_shape());
            patch["readonly"] = body["readonly"].clone();
            if current["type"] == "ssh" {
                // The menu sends the access fields; `readonly` is what they add up to and is
                // compared only so that a caller with a different idea of it is told.
                patch[policy::SSH_UNRESTRICTED] = body[policy::SSH_UNRESTRICTED].clone();
                patch[policy::EXTRA_COMMANDS] = body[policy::EXTRA_COMMANDS].clone();
            }
            let mut next = draft(&mut patch, &s)?;
            ensure!(
                next["readonly"] == body["readonly"],
                reasons::ssh_permission_inconsistent()
            );
            next["updatedAt"] = json!(now());
            let before = permission_snapshot(&current);
            let after = permission_snapshot(&next);
            // Record the administrator's intent before committing; audit failure must not silently widen access.
            let mut event = described(
                json!({"client":ADMIN_CLIENT,"via":"app","connection":current["name"],"connType":current["type"],"environment":current["environment"],"action":"connection_permissions"}),
                &reasons::event_permissions_changed(&before, &after),
            );
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            let audit_id = audit.begin(&event).map_err(audit_unavailable)?;
            let mut s = shared.lock().unwrap();
            if !s.vault.unlocked()
                || s.auth_epoch != epoch
                || !s.sessions.contains(session_header)
                || !connections(&s).iter().any(|c| c == &current)
            {
                drop(s);
                event["status"] = json!("denied");
                let reason = reasons::permission_not_changed();
                note_reason(&mut event, &reason);
                audit.finish(audit_id, &event).map_err(audit_unavailable)?;
                return coded(409, "permission_changed", reason);
            }
            let mut data = s.vault.data.clone();
            let entry = data["connections"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|c| c["id"] == *id)
                .unwrap();
            *entry = next.clone();
            let committed = s.vault.commit(data);
            drop(s);
            if let Err(e) = committed {
                event["status"] = json!("error");
                event["message"] = json!(e.to_string());
                if let Err(audit_error) = audit.finish(audit_id, &event) {
                    crate::log("permission_audit_finish_failed", &audit_error.to_string());
                }
                crate::log(
                    "connection_permissions_failed",
                    &format!("id={id} error={e}"),
                );
                return Err(e);
            }
            event["status"] = json!("ok");
            if let Err(e) = audit.finish(audit_id, &event) {
                crate::log("permission_audit_finish_failed", &e.to_string());
            }
            crate::log(
                "connection_permissions_changed",
                &format!("id={id} before={before} after={after}"),
            );
            Ok(public(next))
        }
        ("POST", ["connections"]) => {
            ensure!(
                !text(&body, "name").trim().is_empty(),
                reasons::name_and_type_required()
            );
            ensure!(
                !connections(&s)
                    .iter()
                    .any(|c| c["name"] == body["name"] && c["id"] != body["id"]),
                reasons::connection_name_taken()
            );
            let moved = confirm_move(&mut s, &body)?;
            let mut conn = draft(&mut body, &s)?;
            conn["updatedAt"] = json!(now());
            let previous = connections(&s).iter().find(|c| c["id"] == conn["id"]);
            let changed: Vec<&str> = POLICY_FIELDS
                .iter()
                .filter(|(field, _)| {
                    previous.is_some_and(|old| rule_value(old, field) != rule_value(&conn, field))
                })
                .map(|(_, label)| *label)
                .collect();
            let created = previous.is_none();
            let mut data = s.vault.data.clone();
            let all = data["connections"].as_array_mut().unwrap();
            // The list order is the administrator's own arrangement, so an edit must stay where it
            // is; only a new connection goes to the end.
            match all.iter_mut().find(|c| c["id"] == conn["id"]) {
                Some(entry) => *entry = conn.clone(),
                None => all.push(conn.clone()),
            }
            s.vault.commit(data)?;
            crate::log("connection_saved", text(&conn, "id"));
            let audit = s.audit.clone();
            drop(s);
            if moved {
                admin_record(
                    &audit,
                    "connection_moved",
                    &conn,
                    reasons::event_connection_moved(),
                );
            }
            if created {
                let what = if conn["readonly"] == true {
                    reasons::event_connection_created_readonly()
                } else {
                    reasons::event_connection_created_writable()
                };
                admin_record(&audit, "connection_created", &conn, what);
            } else if !changed.is_empty() {
                admin_record(
                    &audit,
                    "connection_rules_changed",
                    &conn,
                    reasons::event_rules_changed(
                        changed
                            .iter()
                            .map(|field| field.to_string())
                            .collect::<Vec<_>>(),
                    ),
                );
            }
            Ok(public(conn))
        }
        // Switching a connection off keeps its settings and grants; only the AI's access stops.
        ("POST", ["connections", id, "enabled"]) => {
            ensure!(body["enabled"].is_boolean(), reasons::enabled_shape());
            let enabled = body["enabled"] == true;
            let mut data = s.vault.data.clone();
            let entry = data["connections"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|c| c["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            if enabled {
                entry.as_object_mut().unwrap().remove("disabled");
            } else {
                entry["disabled"] = json!(true);
            }
            entry["updatedAt"] = json!(now());
            let saved = entry.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            let what = if enabled {
                reasons::event_connection_enabled()
            } else {
                reasons::event_connection_disabled()
            };
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":saved["name"],"connType":saved["type"],"environment":saved["environment"],"action":if enabled {"connection_enabled"} else {"connection_disabled"},"status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log(
                if enabled {
                    "connection_enabled"
                } else {
                    "connection_disabled"
                },
                id,
            );
            Ok(public(saved))
        }
        ("POST", ["connections", "order"]) => {
            // The page sends the complete arrangement. Anything other than a permutation of the
            // saved connections means its list is stale, and applying it could drop or duplicate one.
            let wanted: Vec<&str> = body["ids"]
                .as_array()
                .map(|ids| ids.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let current = connections(&s);
            let unique: HashSet<&str> = wanted.iter().copied().collect();
            if wanted.len() != current.len()
                || unique.len() != current.len()
                || !current.iter().all(|c| unique.contains(text(c, "id")))
            {
                return coded(409, "connections_changed", reasons::connections_changed());
            }
            let ordered: Vec<Value> = wanted
                .iter()
                .filter_map(|id| current.iter().find(|c| text(c, "id") == *id).cloned())
                .collect();
            let mut data = s.vault.data.clone();
            data["connections"] = json!(ordered);
            s.vault.commit(data)?;
            crate::log("connections_reordered", &format!("count={}", wanted.len()));
            Ok(json!({"ok":true}))
        }
        ("DELETE", ["connections", id]) => {
            let users: Vec<_> = connections(&s)
                .iter()
                .filter(|c| c["via"] == *id)
                .map(|c| text(c, "name"))
                .collect();
            ensure!(
                users.is_empty(),
                reasons::connection_used_as_jump(
                    users
                        .iter()
                        .map(|user| user.to_string())
                        .collect::<Vec<_>>()
                )
            );
            let mut data = s.vault.data.clone();
            data["connections"]
                .as_array_mut()
                .unwrap()
                .retain(|c| c["id"] != *id);
            // Remove stale grants atomically with the resource, including per-connection overrides.
            for token in data["tokens"].as_array_mut().unwrap() {
                if let Some(scope) = token["connections"].as_array_mut() {
                    scope.retain(|value| value != id);
                }
                if let Some(modes) = token["connectionModes"].as_object_mut() {
                    modes.remove(*id);
                }
                if let Some(rules) = token[TOKEN_RULES_FIELD].as_object_mut() {
                    rules.remove(*id);
                }
            }
            // Only the labels: the audit line has no use for the connection's secrets.
            let removed = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .map(|c| json!({"name":c["name"],"type":c["type"],"environment":c["environment"]}));
            s.vault.commit(data)?;
            crate::log("connection_deleted", id);
            if let Some(removed) = removed {
                let audit = s.audit.clone();
                drop(s);
                admin_record(
                    &audit,
                    "connection_deleted",
                    &removed,
                    reasons::event_connection_deleted(),
                );
                if let Err(e) = audit.forget_connection(id) {
                    crate::log("connection_activity_failed", &e.to_string());
                }
            }
            Ok(json!({"ok":true}))
        }
        ("POST", ["connections", "test"]) => {
            // Testing a draft dials out with the saved secrets just as saving would.
            confirm_move(&mut s, &body)?;
            let conn = crate::vault::SensitiveJson(draft(&mut body, &s)?);
            let all =
                crate::vault::SensitiveJson(Value::Array(execution_chain(connections(&s), &conn)));
            drop(s);
            test_connection(shared, &conn, all.as_array().unwrap())
        }
        ("POST", ["connections", id, "test"]) => {
            let conn = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            let conn = crate::vault::SensitiveJson(conn);
            let all =
                crate::vault::SensitiveJson(Value::Array(execution_chain(connections(&s), &conn)));
            drop(s);
            test_connection(shared, &conn, all.as_array().unwrap())
        }
        ("POST", ["connections", id, "reveal"]) => {
            let conn = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            let conn = crate::vault::SensitiveJson(conn);
            master(&mut s, text(&body, "password"), false)?;
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":conn["name"],"connType":conn["type"],"action":"reveal","status":"ok"}), &reasons::event_secret_viewed()))?;
            let s = shared.lock().unwrap();
            ensure!(
                s.vault.unlocked() && s.auth_epoch == epoch && s.sessions.contains(session_header),
                reasons::session_gone_no_secret()
            );
            ensure!(
                connections(&s).iter().any(|current| current == &*conn),
                reasons::connection_changed_no_secret()
            );

            Ok(
                json!({"password":text(&conn,"password"),"privateKey":text(&conn,"privateKey"),"passphrase":text(&conn,"passphrase")}),
            )
        }
        _ => error(404, reasons::endpoint_missing()),
    }
}
