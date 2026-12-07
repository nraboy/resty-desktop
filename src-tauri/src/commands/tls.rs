//! TLS trust for the app's own HTTP requests (webhook delivery and the rest-server probe).
//! restic does its own certificate checking and is unaffected.
//!
//! Both the Mozilla roots built into the app and the OS certificate store are trusted. The
//! built-in list keeps public endpoints working where the OS store is sparse (Windows installs
//! some roots only on first use, which `rustls-native-certs` doesn't trigger); the OS store
//! covers a private CA, as restic does. ureq's `native-certs` feature stays **off** because it
//! *replaces* the built-in list for every agent rather than adding to it.

use std::sync::{Arc, OnceLock};

fn root_store() -> rustls::RootCertStore {
    let mut roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    // An unreadable OS store just leaves the built-in list.
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().unwrap_or_default());
    roots
}

/// The config every `ureq` agent in the app must be built with. Loaded once, so a newly trusted
/// CA applies after a restart. Call from a blocking thread: the first call reads the OS store.
pub(crate) fn client_config() -> Arc<rustls::ClientConfig> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("ring supports the default TLS versions")
                .with_root_certificates(root_store())
                .with_no_client_auth();
            Arc::new(config)
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_store_keeps_the_built_in_roots() {
        let store = root_store();
        assert!(store.roots.len() >= webpki_roots::TLS_SERVER_ROOTS.len());
        for root in webpki_roots::TLS_SERVER_ROOTS {
            assert!(store.roots.iter().any(|r| r.subject == root.subject));
        }
    }

    /// Network check: `cargo test public_https -- --ignored`.
    #[test]
    #[ignore]
    fn public_https_handshake_succeeds() {
        let agent = ureq::AgentBuilder::new().tls_config(client_config()).build();
        agent.get("https://github.com").call().unwrap();
    }
}
