use super::*;

pub(super) fn execute(
    shared: &Shared,
    t: &Value,
    via: &str,
    name: &str,
    kind: &str,
    content: &str,
    options: CallOptions,
) -> Result<Value> {
    let CallOptions { limit, task } = options;
    let row_limit = query_limit(limit)?;
    let mut event = json!({"client":t["name"],"tokenId":t["id"],"via":via,"connection":name,"connType":kind,"action":match kind{"redis"=>"command","ssh"=>"exec",_=>"query"},"content":content,"taskId":task["id"],"taskTitle":task["title"]});
    let (conn, all, revision, mut permit, approval, epoch, audit) = {
        let mut s = shared.lock().unwrap();
        // A lock/revocation that arrived after authentication must still win before remote access.
        let live = s.vault.unlocked()
            && s.vault.data["tokens"].as_array().is_some_and(|a| {
                a.iter().any(|x| {
                    x["id"] == t["id"]
                        && usable(x)
                        && x["connections"] == t["connections"]
                        && x["connectionModes"] == t["connectionModes"]
                        && x[TOKEN_RULES_FIELD] == t[TOKEN_RULES_FIELD]
                })
            });
        if !live {
            return error(401, reasons::token_no_longer_valid_retry());
        }
        // Count policy denials too: a broken agent must not bypass limits by retrying rejected SQL.
        let permit = match s.limits.acquire(text(t, "id")) {
            Ok(permit) => permit,
            Err(rejected) => {
                event["status"] = json!("denied");
                note_reason(&mut event, &rejected.reason);
                let audit = s.audit.clone();
                drop(s);
                audit.record(&event).map_err(audit_unavailable)?;
                crate::log("token_rate_limited", text(t, "id"));
                return Err(ApiError::new(429, "rate_limited", rejected.reason)
                    .retry_after(rejected.retry_after_secs)
                    .into());
            }
        };
        // Recorded with the access, including refusals: "what happened on production" has to
        // cover the attempts that were turned away. Only the label is copied, never the connection.
        if let Some(environment) = connections(&s)
            .iter()
            .find(|c| text(c, "name") == name)
            .and_then(|c| c["environment"].as_str())
        {
            event["environment"] = json!(environment);
        }
        let effective = match authorize(&s, t, name, Some(kind), content, row_limit) {
            Ok(c) => crate::vault::SensitiveJson(c),
            Err(e) => {
                event["status"] = json!("denied");
                describe_outcome(&mut event, &e);
                let audit = s.audit.clone();
                drop(s);
                audit.record(&event).map_err(audit_unavailable)?;
                return Err(e);
            }
        };
        let needs_approval = write_approval_required(&s, &effective)
            && !policy::provably_readonly(&effective, content);
        let approval = if needs_approval {
            match s.approvals.enqueue(json!({"token":t["name"],"tokenId":t["id"],"connection":name,"kind":kind,"environment":effective["environment"],"content":content,"intent":task["title"],"taskId":task["id"],"via":via})) {
                Ok(id) => Some(id),
                Err(e) => {
                    // Approval forced on by a damaged settings file is worth saying: the user did
                    // not ask for it, and the fix is in Settings rather than in this request.
                    let forced = s.settings.load_warning.clone();
                    event["status"] = json!("denied");
                    describe_outcome(&mut event, &e);
                    let audit = s.audit.clone();
                    drop(s);
                    audit.record(&event).map_err(audit_unavailable)?;
                    let mut refusal =
                        ApiError::new(403, "approval_unavailable", reasons::from_error(&e));
                    if let Some(forced) = forced {
                        refusal = refusal.hint(forced.message);
                    }
                    return Err(refusal.into());
                }
            }
        } else {
            None
        };
        let chain = execution_chain(connections(&s), &effective);
        (
            effective,
            crate::vault::SensitiveJson(Value::Array(chain)),
            connection_revision(connections(&s))?,
            permit,
            approval,
            s.auth_epoch,
            s.audit.clone(),
        )
    };
    // Audit I/O can wait on SQLite; keep management and locking independent of that wait.
    let pending = match if approval.is_some() {
        audit.await_approval(&event)
    } else {
        audit.begin(&event)
    } {
        Ok(id) => id,
        Err(e) => {
            if let Some(id) = &approval {
                shared.lock().unwrap().approvals.remove(id);
            }
            return Err(audit_unavailable(e));
        }
    };
    if let Some(id) = approval {
        crate::log("approval_requested", &format!("id={id} audit={pending}"));
        permit.suspend();
        loop {
            let mut s = shared.lock().unwrap();
            // Approval never widens policy and cannot survive a lock, expiry, grant or connection change.
            let live = s.auth_epoch == epoch
                && s.vault.unlocked()
                && write_approval_required(&s, &conn)
                && s.vault.data["tokens"]
                    .as_array()
                    .is_some_and(|xs| xs.iter().any(|x| x == t && usable(x)))
                && connection_revision(connections(&s))? == revision;
            let decision = if live {
                s.approvals.decision(&id)
            } else {
                Some(crate::approvals::Decision::AuthorizationChanged)
            };
            if let Some(decision) = decision {
                s.approvals.remove(&id);
                if decision != crate::approvals::Decision::Allowed {
                    event["status"] = json!("denied");
                    let reason = decision.reason();
                    note_reason(&mut event, &reason);
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    crate::log("approval_cancelled", &format!("id={id}"));
                    return coded(403, "approval_denied", reason);
                }
                // Preserve the human decision independently of the eventual execution outcome.
                event["approvedAt"] = json!(chrono::Utc::now().to_rfc3339());
                // Recheck policy at dispatch, never rely on what was true when the dialog opened.
                if let Err(e) = authorize(&s, t, name, Some(kind), content, row_limit) {
                    event["status"] = json!("denied");
                    event["message"] = json!(e.to_string());
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    return Err(e);
                }
                if let Err(rejected) = permit.resume() {
                    event["status"] = json!("denied");
                    note_reason(&mut event, &rejected.reason);
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    crate::log(
                        "approval_execution_busy",
                        &format!("id={id} token={}", text(t, "id")),
                    );
                    return Err(ApiError::new(429, "rate_limited", rejected.reason)
                        .retry_after(rejected.retry_after_secs)
                        .into());
                }
                event["status"] = json!("pending");
                drop(s);
                audit.finish(pending, &event).map_err(audit_unavailable)?;
                crate::log("approval_consumed", &format!("id={id} audit={pending}"));
                break;
            }
            drop(s);
            std::thread::sleep(crate::approvals::POLL_INTERVAL);
        }
    }
    // Revalidate after unlocked audit I/O: a concurrent lock or edit must still prevent dispatch.
    let live = {
        let s = shared.lock().unwrap();
        s.auth_epoch == epoch
            && s.vault.unlocked()
            && connection_revision(connections(&s))? == revision
            && s.vault.data["tokens"]
                .as_array()
                .is_some_and(|tokens| tokens.iter().any(|current| current == t && usable(current)))
            && !(write_approval_required(&s, &conn)
                && !policy::provably_readonly(&conn, content)
                && event["approvedAt"].is_null())
    };
    if !live {
        event["status"] = json!("denied");
        let reason = reasons::authorization_changed_recheck();
        note_reason(&mut event, &reason);
        audit.finish(pending, &event).map_err(audit_unavailable)?;
        return coded(403, "policy_denied", reason);
    }
    // Every check has passed and the request is about to reach the connection: that is "used".
    // A refusal is not. Bookkeeping only, so a failure here must not stop the request.
    if let Err(e) = audit.touch_connection(text(&conn, "id"), text(t, "name")) {
        crate::log("connection_activity_failed", &e.to_string());
    }
    // Cap plain SELECTs in the database itself; the audit keeps the AI's original text.
    let run_content = if crate::catalog::sql(kind) {
        policy::cap_rows(kind, content, row_limit + 1).unwrap_or_else(|| content.to_string())
    } else {
        content.to_string()
    };
    let started = Instant::now();
    let result = connectors::run(&conn, all.as_array().unwrap(), &run_content, &|c, key| {
        verify_ssh_host(shared, c, key)
    });
    event["durationMs"] = json!(started.elapsed().as_millis() as u64);
    let result = match result {
        Ok(mut value) => {
            event["status"] = json!("ok");
            // An accepted SSH request can still fail remotely; success now describes execution, not admission.
            if kind == "ssh" && value["code"].as_i64().is_some_and(|code| code != 0) {
                if connectors::grep_no_match(content, &value) {
                    event["outcome"] = json!("no_match");
                    note_reason(&mut event, &reasons::grep_no_match());
                    value["outcome"] = json!("no_match");
                } else {
                    // Still a failed result for filters and counts, but marked apart from "could not
                    // run at all": the command did run and its output was returned.
                    event["status"] = json!("error");
                    event["outcome"] = json!(connectors::EXIT_NONZERO_OUTCOME);
                    note_reason(
                        &mut event,
                        &reasons::exit_nonzero(value["code"].as_i64().unwrap_or_default()),
                    );
                }
            }
            event["rows"] = value
                .get("rowCount")
                .or_else(|| value.get("affectedRows"))
                .cloned()
                .unwrap_or(Value::Null);
            if crate::catalog::sql(kind)
                && value["columns"].as_array().is_some_and(|a| !a.is_empty())
            {
                event["rowsKind"] = json!("returned");
            }
            if value["truncated"] == true {
                note_reason(&mut event, &reasons::result_truncated());
            }
            let mut masked = std::collections::BTreeSet::new();
            // SSH output is free text; everything else is structured and can be masked by key.
            if kind != "ssh" && conn["maskSecrets"] != false {
                policy::mask_secrets(&mut value, &mut masked);
            }
            // Denied columns are the owner's explicit choice and do not depend on the generic switch.
            if crate::catalog::sql(kind) {
                crate::sql_rules::mask_denied(&conn, content, &mut value, &mut masked);
            }
            if !masked.is_empty() {
                value["maskedColumns"] = json!(masked.iter().collect::<Vec<_>>());
            }
            Ok(value)
        }
        Err(e) => {
            let denied = e
                .downcast_ref::<mysql::Error>()
                .is_some_and(|e| matches!(e,mysql::Error::MySqlError(e) if e.code==1792))
                || e.downcast_ref::<tokio_postgres::Error>()
                    .and_then(|e| e.as_db_error())
                    .is_some_and(|e| e.code().code() == "25006");
            event["status"] = json!(if denied { "denied" } else { "error" });
            if denied {
                // The database's own words go along as a value: they say which statement tripped.
                let reason = reasons::readonly_transaction_refused(&e);
                note_reason(&mut event, &reason);
                Err(ApiError::new(403, "readonly_violation", reason).into())
            } else {
                let (reason, unreached) = connectors::failure(&conn, all.as_array().unwrap(), &e);
                note_reason(&mut event, &reason);
                let code = if unreached {
                    "network_unreachable"
                } else {
                    "execution_failed"
                };
                Err(ApiError::new(502, code, reason).into())
            }
        }
    };
    // The operation already happened; an audit storage problem is reported, never turned into a failure.
    let audit = shared.lock().unwrap().audit.clone();
    match (audit.finish(pending, &event), result) {
        (Ok(()), result) => result,
        (Err(e), Ok(mut value)) => {
            crate::log("audit_finish_failed", &e.to_string());
            value["auditWarning"] = json!(
                "It ran successfully, but writing the audit result failed; the record will show as unfinished"
            );
            Ok(value)
        }
        (Err(e), Err(failure)) => {
            crate::log("audit_finish_failed", &e.to_string());
            Err(failure)
        }
    }
}
/// Scope, type and policy checks shared by real executions and `check_policy` dry runs. Errors carry
/// the code the AI should branch on; `kind` is None when the caller only knows the connection name.
pub(super) fn authorize(
    s: &State,
    t: &Value,
    name: &str,
    kind: Option<&str>,
    content: &str,
    row_limit: usize,
) -> Result<Value> {
    let c = connections(s)
        .iter()
        .find(|c| text(c, "name") == name)
        .ok_or_else(|| {
            ApiError::new(
                404,
                "connection_not_found",
                reasons::connection_not_found(name),
            )
        })?;
    if !policy::allowed(t, c) {
        return hinted(
            403,
            "out_of_scope",
            reasons::connection_out_of_scope(name),
            "This is the scope of the token, not a missing connection: use list_connections to see what you can access. If this connection is needed, ask the user to add it to the token under AI Tokens in Warden.",
        );
    }
    // Checked after scope, so a token that may not see this connection learns nothing about it.
    if let Some(hop) = disabled_hop(c, connections(s)) {
        let message = if std::ptr::eq(hop, c) {
            reasons::connection_disabled(name)
        } else {
            reasons::jump_disabled(name, text(hop, "name"))
        };
        return hinted(
            403,
            "connection_disabled",
            message,
            "The administrator has disabled this for now; nothing is wrong with the command or the permission. Do not retry and do not work around it. Tell the user, who can re-enable it on the Connections page in Warden when needed.",
        );
    }
    if kind.is_some_and(|k| k != text(c, "type")) {
        return coded(403, "type_mismatch", reasons::connection_type_mismatch());
    }
    let mut effective = effective_connection(t, c);
    // A refusal alone looks like a broken command and gets retried verbatim; tell the AI it is a
    // permission boundary and what it can do instead.
    // The advice is only worth composing for a refusal; most requests pass.
    let denied = |effective: &Value, e: anyhow::Error| {
        let hint = policy::denial_hint(effective, content);
        ApiError::new(403, "policy_denied", reasons::from_error(&e)).hint(hint)
    };
    policy::check(c, content).map_err(|e| denied(&effective, e))?;
    effective["_rowLimit"] = json!(row_limit);
    policy::check(&effective, content).map_err(|e| denied(&effective, e))?;
    Ok(effective)
}
