use super::*;

/// Rewrites SSH connections saved under the earlier permission model into the current one. Runs
/// on every unlock and does nothing once no connection carries the old fields.
///
/// The earlier model had three command modes, a list of sudo-managed services and a list of
/// allowed directories. Two of the modes carry over unchanged:
/// - view only → read-only;
/// - unrestricted → unrestricted.
///
/// The rest has no counterpart, and the rule for each is "never leave the AI with more than the
/// user had agreed to without the user seeing it":
/// - a custom command list (it replaced the view commands) → read-only. Writes it allowed are
///   gone; the view commands it did not list are now available. The list is kept, out of force.
/// - an empty custom list meant "refuse everything" → read-only *and disabled*, so that it
///   still runs nothing until someone looks.
/// - sudo-managed services → out of force, kept for reference.
/// - allowed directories were a restriction, so dropping them widens what can be reached →
///   the connection is disabled until someone has reviewed it.
///
/// Each changed connection gets an audit record and a note the interface shows on it.
pub(super) fn migrate_ssh_access(s: &mut State) {
    s.migration_failed = false;
    let mut data = s.vault.data.clone();
    let mut records: Vec<(Value, reasons::Reason)> = Vec::new();
    for c in data["connections"].as_array_mut().into_iter().flatten() {
        let carries_old = RETIRED_SSH_FIELDS.iter().any(|field| !c[*field].is_null());
        // Older still: saved before the mode field existed, when a connection that was not
        // read-only ran anything. In the current model "not read-only" is always spelled out by
        // one of the two access fields, so a connection with neither is one of those.
        let predates_modes = c["readonly"] != true
            && c[policy::SSH_UNRESTRICTED] != true
            && c[policy::EXTRA_COMMANDS].is_null();
        if c["type"] != "ssh" || !(carries_old || predates_modes) {
            continue;
        }
        let list = |field: &str| c[field].as_array().cloned().unwrap_or_default();
        let (commands, services, directories) = (
            list("commandAllowlist"),
            list("sudoServices"),
            list("configPaths"),
        );
        // Read the old fields the way the old check did: restricted when the flag was set or the
        // mode was the custom list; a custom list when the mode said so or a list was present.
        let was_restricted =
            c["readonly"].as_bool().unwrap_or(false) || c["sshPolicy"] == "allowlist";
        let had_custom_list =
            was_restricted && (c["sshPolicy"] == "allowlist" || !commands.is_empty());
        let mut retired = serde_json::Map::new();
        let mut disable = false;
        if had_custom_list {
            retired.insert("commands".into(), json!(commands));
            if commands.is_empty() {
                disable = true;
                records.push((c.clone(), reasons::event_ssh_empty_list_disabled()));
            } else {
                records.push((
                    c.clone(),
                    reasons::event_ssh_custom_list_retired(commands.len()),
                ));
            }
        }
        if !services.is_empty() {
            retired.insert("sudoServices".into(), json!(services));
            records.push((
                c.clone(),
                reasons::event_ssh_sudo_services_retired(services.len()),
            ));
        }
        if !directories.is_empty() {
            retired.insert("configPaths".into(), json!(directories));
            disable = true;
            records.push((
                c.clone(),
                reasons::event_ssh_directories_retired(directories.len()),
            ));
        }
        let fields = c.as_object_mut().unwrap();
        for field in RETIRED_SSH_FIELDS {
            fields.remove(*field);
        }
        fields.remove(policy::EXTRA_COMMANDS);
        if was_restricted {
            fields.remove(policy::SSH_UNRESTRICTED);
        } else {
            fields.insert(policy::SSH_UNRESTRICTED.into(), json!(true));
        }
        fields.insert("readonly".into(), json!(was_restricted));
        if disable {
            fields.insert("disabled".into(), json!(true));
        }
        if !retired.is_empty() {
            fields.insert(SSH_RETIRED_FIELD.into(), Value::Object(retired));
        }
    }
    if data == s.vault.data {
        return;
    }
    // Until this is written the old fields are still in the vault and the check, which no longer
    // reads them, treats those connections as read-only: failing here narrows, never widens.
    if let Err(e) = s.vault.commit(data) {
        s.migration_failed = true;
        crate::log("ssh_access_migration_failed", &format!("{e:#}"));
        return;
    }
    for (connection, what) in records {
        crate::log("ssh_access_migrated", text(&connection, "id"));
        admin_record(&s.audit, "connection_migrated", &connection, what);
    }
}
