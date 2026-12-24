//! Per-token admission control keeps a runaway client from occupying every HTTP worker.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
const WINDOW: Duration = Duration::from_secs(60);
const REQUESTS_PER_WINDOW: usize = 60;
const CONCURRENT_REQUESTS: usize = 2;
#[derive(Default)]
struct Entry {
    start: Option<Instant>,
    requests: usize,
    active: usize,
}
#[derive(Default, Clone)]
pub struct Limits(Arc<Mutex<HashMap<String, Entry>>>);
/// Why admission failed and how long the caller should wait; surfaced as HTTP 429 + Retry-After.
#[derive(Debug)]
pub struct Rejected {
    pub reason: crate::reasons::Reason,
    pub retry_after_secs: u64,
}
pub struct Permit {
    limits: Limits,
    id: String,
    active: bool,
}
impl Limits {
    /// Only admitted executions consume quota; rejected retries cannot extend the window.
    pub fn acquire(&self, id: &str) -> Result<Permit, Rejected> {
        self.acquire_at(id, Instant::now())
    }
    fn acquire_at(&self, id: &str, now: Instant) -> Result<Permit, Rejected> {
        let mut entries = self.0.lock().unwrap();
        entries.retain(|_, e| {
            e.active > 0
                || e.start
                    .is_some_and(|start| now.duration_since(start) < WINDOW)
        });
        let entry = entries.entry(id.to_owned()).or_default();
        if entry.active >= CONCURRENT_REQUESTS {
            return Err(Rejected {
                reason: crate::reasons::token_busy(CONCURRENT_REQUESTS),
                retry_after_secs: 1,
            });
        }
        if entry
            .start
            .is_none_or(|start| now.duration_since(start) >= WINDOW)
        {
            entry.start = Some(now);
            entry.requests = 0;
        }
        if entry.requests >= REQUESTS_PER_WINDOW {
            let remaining = entry
                .start
                .map(|start| WINDOW.saturating_sub(now.duration_since(start)))
                .unwrap_or(WINDOW);
            return Err(Rejected {
                reason: crate::reasons::token_rate_limited(REQUESTS_PER_WINDOW),
                retry_after_secs: remaining.as_secs() + 1,
            });
        }
        entry.requests += 1;
        entry.active += 1;
        Ok(Permit {
            limits: self.clone(),
            id: id.to_owned(),
            active: true,
        })
    }
}
impl Permit {
    /// Approval waiting must not consume execution capacity or charge a second request on resume.
    pub fn suspend(&mut self) {
        if self.active {
            self.limits
                .0
                .lock()
                .unwrap()
                .get_mut(&self.id)
                .unwrap()
                .active -= 1;
            self.active = false;
        }
    }
    pub fn resume(&mut self) -> Result<(), Rejected> {
        if self.active {
            return Ok(());
        }
        let mut entries = self.limits.0.lock().unwrap();
        let entry = entries.entry(self.id.clone()).or_default();
        if entry.active >= CONCURRENT_REQUESTS {
            return Err(Rejected {
                reason: crate::reasons::approval_resume_busy(),
                retry_after_secs: 1,
            });
        }
        entry.active += 1;
        self.active = true;
        Ok(())
    }
}
impl Drop for Permit {
    // RAII releases capacity on database errors and early returns as well as success.
    fn drop(&mut self) {
        if let Some(entry) = self
            .limits
            .0
            .lock()
            .unwrap()
            .get_mut(&self.id)
            .filter(|_| self.active)
        {
            entry.active -= 1;
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrency_is_per_token_and_permits_release() {
        let limits = Limits::default();
        let first = limits.acquire("a").unwrap();
        let second = limits.acquire("a").unwrap();
        assert!(limits.acquire("a").is_err());
        assert!(limits.acquire("b").is_ok());
        drop(first);
        assert!(limits.acquire("a").is_ok());
        drop(second);
    }
    #[test]
    fn waiting_releases_capacity_and_resume_does_not_charge_twice() {
        let limits = Limits::default();
        let mut waiting = limits.acquire("a").unwrap();
        waiting.suspend();
        let first = limits.acquire("a").unwrap();
        let second = limits.acquire("a").unwrap();
        assert!(waiting.resume().is_err());
        assert_eq!(limits.0.lock().unwrap()["a"].requests, 3);
        drop(first);
        waiting.resume().unwrap();
        assert_eq!(limits.0.lock().unwrap()["a"].requests, 3);
        assert!(limits.acquire("a").is_err());
        drop(waiting);
        drop(second);
        assert_eq!(limits.0.lock().unwrap()["a"].active, 0);
    }
    #[test]
    fn fixed_window_resets_without_sleeping() {
        let limits = Limits::default();
        let now = Instant::now();
        for _ in 0..REQUESTS_PER_WINDOW {
            drop(limits.acquire_at("a", now).unwrap());
        }
        let Err(rejected) = limits.acquire_at("a", now + WINDOW / 2) else {
            panic!("window not enforced");
        };
        assert!((1..=WINDOW.as_secs() + 1).contains(&rejected.retry_after_secs));
        assert!(limits.acquire_at("a", now + WINDOW).is_ok());
    }
}

/// Reserve HTTP capacity for locking and approvals across all tokens, including waiting calls.
pub const MAX_AI_REQUESTS: usize = 4;
#[derive(Clone, Default)]
pub struct AiCapacity(Arc<std::sync::atomic::AtomicUsize>);
pub struct AiSlot(AiCapacity);
impl AiCapacity {
    /// How many AI requests are in flight right now, waiting ones included.
    pub fn active(&self) -> usize {
        self.0.load(std::sync::atomic::Ordering::Acquire)
    }
    // Rust 1.99 把 fetch_update 改名为 try_update 并标为弃用；两台开发机的工具链版本不同，
    // 旧版本上没有新名字，所以先沿用旧名字并关掉这一处警告，等两边都升级后再换。
    #[allow(deprecated)]
    pub fn try_acquire(&self) -> Option<AiSlot> {
        use std::sync::atomic::Ordering;
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
                (active < MAX_AI_REQUESTS).then_some(active + 1)
            })
            .ok()
            .map(|_| AiSlot(self.clone()))
    }
}
impl Drop for AiSlot {
    fn drop(&mut self) {
        self.0.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}
#[cfg(test)]
mod capacity_tests {
    use super::*;
    #[test]
    fn ai_admission_is_bounded_and_releases_on_unwind() {
        let capacity = AiCapacity::default();
        let slots: Vec<_> = (0..MAX_AI_REQUESTS)
            .map(|_| capacity.try_acquire().unwrap())
            .collect();
        assert!(capacity.try_acquire().is_none());
        drop(slots);
        let _ = std::panic::catch_unwind(|| {
            let _slot = capacity.try_acquire().unwrap();
            panic!("fixture");
        });
        assert!(capacity.try_acquire().is_some());
    }
}
