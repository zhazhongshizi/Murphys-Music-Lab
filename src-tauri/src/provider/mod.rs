mod bundle;
mod protocol;
// Version-neutral framing/JSON checks only. V2 never uses v1 payload types.
pub(crate) use protocol::parse_json_value;
mod supervisor;

pub use bundle::{ProviderBundleError, VerifiedProviderBundle};
pub use protocol::{
    EventFrame, FailureFrame, ProtocolError, ProviderFrame, RequestFrame, SuccessFrame,
    WarningFrame, MAX_JSON_DEPTH, MAX_LINE_BYTES,
};
pub use supervisor::ProviderCapabilities as V1Capabilities;
pub use supervisor::{
    HandshakeInfo, ProviderError, ProviderEvent, ProviderLaunch, ProviderRecoveryHook,
    ProviderRecoveryPort, ProviderReply, ProviderRequest, ProviderSupervisor, RequestSemantics,
    SupervisorConfig,
};

use serde::Serialize;

pub const PROVIDER_PROTOCOL_VERSION: u16 = 1;

/// Submit, child output, cancellation and shutdown all arrive on this channel.
/// With no in-flight deadline there is no periodic work.
pub(crate) fn receive_until<T>(
    receiver: &std::sync::mpsc::Receiver<T>,
    deadline: Option<std::time::Instant>,
) -> Result<T, std::sync::mpsc::RecvTimeoutError> {
    match deadline {
        Some(at) => receiver.recv_timeout(at.saturating_duration_since(std::time::Instant::now())),
        None => receiver.recv().map_err(|_| std::sync::mpsc::RecvTimeoutError::Disconnected),
    }
}

/// Non-secret provider lifecycle information safe to expose to the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSnapshot {
    protocol_version: u16,
    state: ProviderState,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capabilities: Option<ProviderCapabilitySummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ProviderState {
    NotStarted,
    Starting,
    Ready,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderCapabilitySummary {
    implemented_methods: Vec<String>,
    auth_methods: Vec<String>,
    search_types: Vec<String>,
    playlist_writes: Vec<String>,
}

impl ProviderSnapshot {
    pub fn transport_ready(&self) -> bool {
        self.state == ProviderState::Ready
    }
    pub fn not_started() -> Self {
        Self {
            protocol_version: PROVIDER_PROTOCOL_VERSION,
            state: ProviderState::NotStarted,
            provider_version: None,
            capabilities: None,
        }
    }

    fn starting() -> Self {
        Self {
            protocol_version: PROVIDER_PROTOCOL_VERSION,
            state: ProviderState::Starting,
            provider_version: None,
            capabilities: None,
        }
    }

    fn ready(handshake: &HandshakeInfo) -> Self {
        Self {
            protocol_version: PROVIDER_PROTOCOL_VERSION,
            state: ProviderState::Ready,
            provider_version: Some(handshake.provider_version.clone()),
            capabilities: Some(ProviderCapabilitySummary {
                implemented_methods: handshake.implemented_methods.clone(),
                auth_methods: handshake.capabilities.auth_methods.clone(),
                search_types: handshake.capabilities.search_types.clone(),
                playlist_writes: handshake.capabilities.playlist_writes.clone(),
            }),
        }
    }

    pub(crate) fn failed() -> Self {
        Self {
            protocol_version: PROVIDER_PROTOCOL_VERSION,
            state: ProviderState::Failed,
            provider_version: None,
            capabilities: None,
        }
    }
}

/// Secret-bearing provider responses must be normalized before crossing this boundary.
pub trait ProviderPort: Send + Sync {
    fn snapshot(&self) -> ProviderSnapshot;
}

/// Request boundary shared by secret-normalizing Rust controllers.
pub trait ProviderRequestPort: Send + Sync {
    fn request(&self, request: ProviderRequest) -> Result<ProviderReply, ProviderError>;
}

impl ProviderRequestPort for ProviderSupervisor {
    fn request(&self, request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
        self.request(request)
    }
}

// Exact host-N membership, including holes from out-of-order or late responses.
#[derive(Default)]
pub(crate) struct HostIds(std::collections::HashMap<u64, u64>);

impl HostIds {
    fn slot(id: &str) -> Option<(u64, u64)> {
        let digits = id.strip_prefix("host-")?;
        if digits.starts_with(['0', '+']) { return None; }
        let n = digits.parse::<u64>().ok()?;
        Some((n / 64, 1 << (n % 64)))
    }

    pub(crate) fn insert(&mut self, id: &str) {
        if let Some((word, bit)) = Self::slot(id) {
            *self.0.entry(word).or_default() |= bit;
        }
    }

    pub(crate) fn contains(&self, id: &str) -> bool {
        Self::slot(id).is_some_and(|(word, bit)| self.0.get(&word).is_some_and(|bits| bits & bit != 0))
    }

    pub(crate) fn remove(&mut self, id: &str) -> bool {
        let Some((word, bit)) = Self::slot(id) else { return false };
        let Some(bits) = self.0.get_mut(&word) else { return false };
        if *bits & bit == 0 { return false; }
        *bits &= !bit;
        if *bits == 0 { self.0.remove(&word); }
        true
    }

    pub(crate) fn clear(&mut self) { self.0.clear(); }
}

#[cfg(test)]
mod tests {
    #[test]
    fn late_replies_release_blocks_exactly_once() {
        let mut ids = super::HostIds::default();
        for n in 1..=100_000 {
            ids.insert(&format!("host-{n}"));
        }
        assert_eq!(ids.0.len(), 1563);
        assert!(!ids.remove("host-01"));
        for n in (1..=100_000).rev() {
            let id = format!("host-{n}");
            assert!(ids.remove(&id));
            assert!(!ids.remove(&id));
        }
        assert!(ids.0.is_empty());
    }

    use super::*;

    #[test]
    fn initial_snapshot_does_not_claim_a_handshake() {
        let value = serde_json::to_value(ProviderSnapshot::not_started())
            .expect("provider snapshot must serialize");

        assert_eq!(value["protocolVersion"], PROVIDER_PROTOCOL_VERSION);
        assert_eq!(value["state"], "notStarted");
        assert!(value.get("capabilities").is_none());
        assert!(value.get("providerVersion").is_none());
    }
}
