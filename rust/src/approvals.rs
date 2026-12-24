//! Single-use approvals bind an immutable request to a short-lived, authenticated desktop review.
use crate::reasons;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
// Fewer pending approvals than HTTP workers leave capacity for the desktop to approve/reject.
pub const MAX_PENDING: usize = 4;
pub const MAX_PENDING_PER_TOKEN: usize = 2;
/// Tool descriptions share the approval contract so clients do not retry blocked writes.
pub const AI_GUIDANCE: &str = "When human approval is on, a write, or an operation that cannot be proven read-only, waits up to 30 seconds. approval_denied means it was refused or timed out; approval_unavailable means no reviewer is available. Tell the user and stop retrying automatically; after a timeout or a dropped connection, check the audit log first.";
pub const TTL: Duration = Duration::from_secs(30);
pub const REVIEWER_LIVENESS: Duration = Duration::from_secs(5);
pub const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// A stable reason survives into audit text instead of conflating a human denial with a timeout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allowed,
    Denied,
    TimedOut,
    ReviewerOffline,
    Cancelled,
    AuthorizationChanged,
}
impl Decision {
    pub fn reason(self) -> reasons::Reason {
        match self {
            Self::Allowed => reasons::approval_allowed(),
            Self::Denied => reasons::approval_denied(),
            Self::TimedOut => reasons::approval_timed_out(TTL.as_secs()),
            Self::ReviewerOffline => reasons::approval_reviewer_offline(),
            Self::Cancelled => reasons::approval_cancelled(),
            Self::AuthorizationChanged => reasons::approval_authorization_changed(),
        }
    }
}
struct Entry {
    value: Value,
    full_content: String,
    deadline: Instant,
    decision: Option<bool>,
}
#[derive(Default)]
pub struct Queue {
    entries: HashMap<String, Entry>,
    seen: Option<Instant>,
}
impl Queue {
    /// Only authenticated desktop polling counts as a reviewer; a background gateway cannot approve itself.
    pub fn list(&mut self) -> Value {
        self.seen = Some(Instant::now());
        json!(
            self.entries
                .values()
                .filter(|e| e.decision.is_none() && e.deadline > Instant::now())
                .map(|e| &e.value)
                .collect::<Vec<_>>()
        )
    }
    pub fn enqueue(&mut self, mut value: Value) -> Result<String> {
        ensure!(
            self.seen.is_some_and(|t| t.elapsed() < REVIEWER_LIVENESS),
            reasons::approval_reviewer_needed()
        );
        ensure!(
            self.entries.len() < MAX_PENDING,
            reasons::approval_queue_full()
        );
        ensure!(
            self.entries
                .values()
                .filter(|e| e.value["tokenId"] == value["tokenId"])
                .count()
                < MAX_PENDING_PER_TOKEN,
            reasons::approval_token_queue_full()
        );
        // Polling carries only a bounded preview; the immutable full command remains available on demand.
        let full_content = value["content"].as_str().unwrap_or_default().to_owned();
        let length = full_content.chars().count();
        value["contentLength"] = json!(length);
        value["contentTruncated"] = json!(length > crate::audit::MAX_CONTENT_CHARS);
        value["content"] = json!(
            full_content
                .chars()
                .take(crate::audit::MAX_CONTENT_CHARS)
                .collect::<String>()
        );
        let id = uuid::Uuid::new_v4().to_string();
        value["id"] = json!(id);
        value["expiresAt"] = json!(
            (chrono::Utc::now() + chrono::Duration::seconds(TTL.as_secs() as i64)).to_rfc3339()
        );
        self.entries.insert(
            id.clone(),
            Entry {
                value,
                full_content,
                deadline: Instant::now() + TTL,
                decision: None,
            },
        );
        Ok(id)
    }
    /// Full content is fetched once by an authenticated reviewer, never repeated in heartbeat responses.
    pub fn detail(&self, id: &str) -> Result<Value> {
        let e = self
            .entries
            .get(id)
            .ok_or_else(|| anyhow::anyhow!(reasons::approval_gone()))?;
        ensure!(
            e.deadline > Instant::now() && e.decision.is_none(),
            reasons::approval_settled()
        );
        let mut value = e.value.clone();
        value["content"] = json!(e.full_content);
        Ok(value)
    }
    /// Decisions cannot be replayed and never alter the command shown in the dialog.
    pub fn decide(&mut self, id: &str, allow: bool) -> Result<()> {
        let e = self
            .entries
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!(reasons::approval_gone()))?;
        ensure!(
            e.deadline > Instant::now() && e.decision.is_none(),
            reasons::approval_settled()
        );
        e.decision = Some(allow);
        Ok(())
    }
    pub fn decision(&self, id: &str) -> Option<Decision> {
        let Some(e) = self.entries.get(id) else {
            return Some(Decision::Cancelled);
        };
        if e.decision == Some(false) {
            return Some(Decision::Denied);
        }
        if e.deadline <= Instant::now() {
            return Some(Decision::TimedOut);
        }
        if self.seen.is_none_or(|t| t.elapsed() >= REVIEWER_LIVENESS) {
            return Some(Decision::ReviewerOffline);
        }
        e.decision.map(|allow| {
            if allow {
                Decision::Allowed
            } else {
                Decision::Denied
            }
        })
    }
    pub fn remove(&mut self, id: &str) {
        self.entries.remove(id);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn polling_bounds_unicode_content_but_detail_keeps_the_exact_request() {
        let mut q = Queue::default();
        q.list();
        let original = format!(
            "{}; DELETE FROM items",
            "界".repeat(crate::audit::MAX_CONTENT_CHARS + 1)
        );
        let id = q
            .enqueue(json!({"tokenId":"a","content":original}))
            .unwrap();
        let polled = q.list();
        assert_eq!(
            polled[0]["content"].as_str().unwrap().chars().count(),
            crate::audit::MAX_CONTENT_CHARS
        );
        assert_eq!(polled[0]["contentLength"], original.chars().count());
        assert_eq!(polled[0]["contentTruncated"], true);
        assert_eq!(q.detail(&id).unwrap()["content"], original);
        q.decide(&id, false).unwrap();
        assert!(q.detail(&id).is_err());
    }
    #[test]
    fn one_token_cannot_fill_the_global_queue() {
        let mut q = Queue::default();
        q.list();
        for _ in 0..MAX_PENDING_PER_TOKEN {
            q.enqueue(json!({"tokenId":"a"})).unwrap();
        }
        assert!(q.enqueue(json!({"tokenId":"a"})).is_err());
        for _ in 0..MAX_PENDING_PER_TOKEN {
            q.enqueue(json!({"tokenId":"b"})).unwrap();
        }
        assert!(q.enqueue(json!({"tokenId":"c"})).is_err());
    }
    #[test]
    fn approval_requires_reviewer_is_bounded_and_single_use() {
        let mut q = Queue::default();
        assert!(q.enqueue(json!({})).is_err());
        q.list();
        let id = q.enqueue(json!({"content":"DELETE FROM fixture"})).unwrap();
        q.decide(&id, true).unwrap();
        assert_eq!(q.decision(&id), Some(Decision::Allowed));
        assert!(q.decide(&id, true).is_err());
        q.remove(&id);
        assert_eq!(q.decision(&id), Some(Decision::Cancelled));
        for i in 0..MAX_PENDING {
            q.enqueue(json!({"tokenId":format!("token-{i}")})).unwrap();
        }
        assert!(q.enqueue(json!({})).is_err());
        let id = q.entries.keys().next().unwrap().clone();
        q.entries.get_mut(&id).unwrap().deadline = Instant::now();
        assert!(q.decide(&id, true).is_err());
        assert_eq!(q.decision(&id), Some(Decision::TimedOut));
    }
}

#[cfg(test)]
mod reason_tests {
    use super::*;
    #[test]
    fn reasons_distinguish_denial_timeout_and_lost_reviewer() {
        let mut q = Queue::default();
        q.list();
        let id = q.enqueue(json!({})).unwrap();
        q.seen = Some(Instant::now() - REVIEWER_LIVENESS);
        assert_eq!(q.decision(&id), Some(Decision::ReviewerOffline));
        q.entries.get_mut(&id).unwrap().deadline = Instant::now();
        assert_eq!(q.decision(&id), Some(Decision::TimedOut));
        q.list();
        let id = q.enqueue(json!({})).unwrap();
        q.decide(&id, false).unwrap();
        assert_eq!(q.decision(&id), Some(Decision::Denied));
    }
}
