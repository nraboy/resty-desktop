pub mod auth;
pub mod backends;
pub mod backup_plan;
pub mod browse;
pub mod cache;
pub mod crypto;
pub mod keychain;
pub mod notify;
pub mod portal;
pub mod purge;
pub mod repo;
pub mod repo_locks;
pub mod rest_probe;
pub mod schedule;
pub mod snapshot;
pub mod tls;
pub mod transfer;
pub mod webhook;

use super::commands::cache::AppDb;

pub(super) fn get_restic_path(db: &AppDb) -> String {
    db.get_setting("restic_path", "restic")
        .unwrap_or_else(|_| "restic".to_string())
}

/// Error text for a restic process that could not be started at all. Every spawn site uses
/// this: the raw OS error ("No such file or directory") reads as if a repository file were
/// missing, not restic itself (issue #57).
pub(super) fn restic_spawn_error(restic_path: &str, err: &std::io::Error) -> String {
    use std::io::ErrorKind;
    match err.kind() {
        ErrorKind::NotFound if restic_path == "restic" => "restic is not installed or could not \
            be found on your PATH. Install restic, or set its full path in Settings → Restic \
            Binary Path."
            .to_string(),
        ErrorKind::NotFound => format!(
            "restic was not found at '{restic_path}'. Check Settings → Restic Binary Path."
        ),
        ErrorKind::PermissionDenied => format!(
            "Permission denied running restic at '{restic_path}'. Check that Settings → Restic \
             Binary Path points to an executable file."
        ),
        _ => format!("Failed to run restic at '{restic_path}': {err}"),
    }
}

/// Prevents a console window from flashing on Windows when spawning restic.
/// On other platforms this is a no-op.
pub(super) trait NoConsole {
    fn no_console(&mut self) -> &mut Self;
    fn augment_path(&mut self) -> &mut Self;
}

impl NoConsole for std::process::Command {
    fn no_console(&mut self) -> &mut Self {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        self
    }

    /// Prepend common binary locations to PATH so that a bare "restic" command
    /// resolves correctly when the app is launched from Finder or a DMG on macOS,
    /// where the inherited PATH is minimal and excludes Homebrew/MacPorts/nix paths.
    fn augment_path(&mut self) -> &mut Self {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let extra = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/opt/local/bin:/nix/var/nix/profiles/default/bin";
            let current = std::env::var("PATH").unwrap_or_default();
            let new_path = if current.is_empty() {
                extra.to_string()
            } else {
                format!("{extra}:{current}")
            };
            self.env("PATH", new_path);
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::restic_spawn_error;
    use std::io::{Error, ErrorKind};

    #[test]
    fn missing_default_binary_says_restic_is_not_installed() {
        let msg = restic_spawn_error("restic", &Error::from(ErrorKind::NotFound));
        assert!(msg.starts_with("restic is not installed"), "{msg}");
        assert!(msg.contains("Restic Binary Path"));
    }

    #[test]
    fn missing_custom_path_names_the_path() {
        let msg = restic_spawn_error("/opt/x/restic", &Error::from(ErrorKind::NotFound));
        assert!(msg.contains("not found at '/opt/x/restic'"), "{msg}");
    }

    #[test]
    fn permission_denied_and_other_errors_name_the_path() {
        let denied = restic_spawn_error("/tmp", &Error::from(ErrorKind::PermissionDenied));
        assert!(denied.starts_with("Permission denied running restic at '/tmp'"), "{denied}");
        let other = restic_spawn_error("/bin/restic", &Error::other("boom"));
        assert_eq!(other, "Failed to run restic at '/bin/restic': boom");
    }

    #[test]
    fn spawning_a_nonexistent_binary_is_reported_as_not_found() {
        let path = "/nonexistent/restic-gui-test/restic";
        let err = std::process::Command::new(path).output().unwrap_err();
        assert!(restic_spawn_error(path, &err).contains("not found at"));
    }
}
